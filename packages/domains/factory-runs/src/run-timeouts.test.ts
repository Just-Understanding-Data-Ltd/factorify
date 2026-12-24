import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { requestRunCancel } from "./run-cancellation";
import { timeOutExpiredRuns } from "./run-timeouts";
import { workflowJournal } from "./schema";
import { createWorkflowJournalFactory, eventsOf, openDurableWorkflowDb, runState, seedRun } from "./testing";

const HOUR = 3_600_000;
const NOW = new Date("2026-03-10T12:00:00.000Z");
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR).toISOString();
/** The execution timeout the seeded runs carry unless they opt out: 72 h. */
const TIMEOUT_SEC = 72 * 3600;

/** A run with the default timeout, unless it names another. */
const seed = (raw: DatabaseSync, run: Parameters<typeof seedRun>[1]): void => seedRun(raw, { timeoutSec: TIMEOUT_SEC, ...run });

const timeoutEventsOf = (raw: DatabaseSync, runId: string) => eventsOf(raw, runId).filter(({ type }) => type === "run_timed_out");

const sweep = (db: ReturnType<typeof openDurableWorkflowDb>["db"], batchSize = 100) =>
  timeOutExpiredRuns(db, { now: NOW, batchSize });

const OPEN = ["queued", "running", "sleeping", "paused", "waiting-human-review"] as const;

describe("run timeouts", () => {
  // @spec INV-DUR-010
  it.effect("times out every open run past its own execution timeout, whatever it is doing, off its worker, with reason execution_timeout", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    for (const status of OPEN) {
      seed(raw, { id: `old-${status}`, status, createdAt: hoursAgo(73) });
      // Exactly at its deadline: the timeout has been reached.
      seed(raw, { id: `due-${status}`, status, createdAt: hoursAgo(72) });
      seed(raw, { id: `young-${status}`, status, createdAt: hoursAgo(71) });
      // No timeout: it may wait as long as it takes, as a Temporal workflow without one does.
      seed(raw, { id: `unbounded-${status}`, status, createdAt: hoursAgo(24 * 3650), timeoutSec: null });
    }
    for (const status of ["passed", "failed", "rejected", "cancelled", "terminated", "timed_out"]) {
      seed(raw, { id: `done-${status}`, status, createdAt: hoursAgo(500) });
    }

    const out = yield* sweep(db);

    expect([...out.timedOutRunIds].sort()).toEqual(OPEN.flatMap((status) => [`old-${status}`, `due-${status}`]).sort());
    for (const status of OPEN) {
      expect(runState(raw, `old-${status}`)).toMatchObject({ status: "timed_out", leased_by_worker: null });
      expect(timeoutEventsOf(raw, `old-${status}`)).toMatchObject([
        {
          actor: "system:run_timeout",
          fromStatus: status,
          toStatus: "timed_out",
          kind: "timeout",
          reason: "execution_timeout",
        },
      ]);
      expect(runState(raw, `due-${status}`).status).toBe("timed_out");
      expect(runState(raw, `young-${status}`).status).toBe(status);
      expect(runState(raw, `unbounded-${status}`).status).toBe(status);
    }
    for (const status of ["passed", "failed", "rejected", "cancelled", "terminated", "timed_out"]) {
      expect(runState(raw, `done-${status}`).status).toBe(status);
      expect(timeoutEventsOf(raw, `done-${status}`)).toEqual([]);
    }
    expect(yield* sweep(db)).toEqual({ timedOutRunIds: [], events: [] });
  }));

  // @spec INV-DUR-010
  it.effect("counts a resumed run's age from its latest reset", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seed(raw, { id: "resumed", status: "queued", createdAt: hoursAgo(200) });
    // Anything else that happened to a run does not give it more time.
    seed(raw, { id: "busy", status: "running", createdAt: hoursAgo(200) });
    raw
      .prepare(
        `INSERT INTO factory_events (event_id, schema_version, event_type, occurred_at, source, actor, run_id, payload_json)
         VALUES ('evt_claimed', '1.0.0', 'run_claimed', ?, 'control-plane', 'worker:w1', 'busy', '{}')`,
      )
      .run(hoursAgo(1));
    raw
      .prepare(
        `INSERT INTO factory_events (event_id, schema_version, event_type, occurred_at, source, actor, run_id, payload_json)
         VALUES ('evt_reset', '1.0.0', 'run_reset', ?, 'control-plane', 'operator', 'resumed', '{}')`,
      )
      .run(hoursAgo(10));
    yield* sweep(db);
    expect(runState(raw, "resumed").status).toBe("queued");
    expect(runState(raw, "busy").status).toBe("timed_out");
  }));

  // @spec INV-DUR-010
  // @spec INV-DUR-008
  it.effect("closes a timed-out run's scope: its open activities are cancelled and the runs below it asked to cancel", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seed(raw, { id: "parent", status: "running", createdAt: hoursAgo(80) });
    seed(raw, { id: "child", status: "queued", parent: "parent", createdAt: hoursAgo(1) });
    seed(raw, { id: "busy", status: "running", parent: "parent", createdAt: hoursAgo(1) });
    raw
      .prepare(
        `INSERT INTO run_activities (id, run_id, stage_id, activity_name, attempt, status, cost_millicents, scheduled_at,
           created_at, updated_at)
         VALUES ('a1', 'parent', 'render', 'render', 1, 'running', 0, ?, ?, ?)`,
      )
      .run(hoursAgo(2), hoursAgo(2), hoursAgo(2));

    raw
      .prepare(
        `INSERT INTO run_activities (id, run_id, stage_id, activity_name, activity_kind, attempt, status, cost_millicents, scheduled_at,
           created_at, updated_at)
         VALUES ('att', 'parent', 'render', 'attempt', 'attempt', 1, 'running', 0, ?, ?, ?)`,
      )
      .run(hoursAgo(2), hoursAgo(2), hoursAgo(2));
    raw
      .prepare(
        `INSERT INTO approval_gates (id, run_id, factory_id, gate_id, mode, status, deferred_token, created_at)
         VALUES ('apr', 'parent', 'f1', 'look', 'needs_human_approve', 'pending', 'deferred:apr', ?)`,
      )
      .run(hoursAgo(2));

    const out = yield* sweep(db);

    expect(raw.prepare(`SELECT status FROM approval_gates WHERE id = 'apr'`).get()).toMatchObject({ status: "superseded" });
    // The attempt under way records that it was the timeout that ended it.
    expect(raw.prepare(`SELECT status, output_json FROM run_activities WHERE id = 'att'`).get()).toEqual({
      status: "timed_out",
      output_json: JSON.stringify({ outcome: "timed_out" }),
    });
    expect(out.timedOutRunIds).toEqual(["parent"]);
    expect(raw.prepare(`SELECT status FROM run_activities WHERE id = 'a1'`).get()).toMatchObject({ status: "cancelled" });
    expect(runState(raw, "child").status).toBe("cancelled");
    expect(eventsOf(raw, "child")).toMatchObject([{ type: "run_cancelled", reason: "parent_closed" }]);
    expect(runState(raw, "busy")).toMatchObject({ status: "running", leased_by_worker: "w1" });
    expect(raw.prepare(`SELECT signal_name, status FROM workflow_signals WHERE run_id = 'busy'`).all()).toEqual([
      { signal_name: "__cancel", status: "delivered" },
    ]);
    expect(out.events.map((event) => [event.runId, event.eventType])).toEqual([
      ["busy", "run_cancel_requested"],
      ["child", "run_cancelled"],
      ["parent", "run_timed_out"],
    ]);
  }));

  // @spec INV-DUR-010
  it.effect("times out at most a batch per call, earliest deadline first", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    for (const [id, hours] of [
      ["a", 80],
      ["c", 100],
      ["b", 90],
    ] as const) {
      seed(raw, { id, status: "queued", createdAt: hoursAgo(hours) });
    }
    const first = yield* sweep(db, 2);
    expect(first.timedOutRunIds).toEqual(["c", "b"]);
    expect(runState(raw, "a").status).toBe("queued");
    // A run cancelled meanwhile is never timed out afterwards.
    yield* requestRunCancel(db, { runId: "a", actor: "alice", at: NOW.toISOString() });
    expect((yield* sweep(db)).timedOutRunIds).toEqual([]);
  }));

  // @spec INV-DUR-010
  it.effect("times out a run in the same sweep as the child that it waits for, whose end wakes it", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seed(raw, { id: "parent", status: "sleeping", createdAt: hoursAgo(80) });
    seed(raw, { id: "child", status: "running", parent: "parent", createdAt: hoursAgo(90) });
    db.insert(workflowJournal)
      .values(createWorkflowJournalFactory({ run_id: "parent", kind: "child", status: "waiting", child_run_id: "child", started_seq: 1, awaited: 1 }))
      .run();
    expect((yield* sweep(db)).timedOutRunIds).toEqual(["child", "parent"]);
    expect(runState(raw, "parent").status).toBe("timed_out");
  }));
});
