import type { DatabaseSync } from "node:sqlite";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { requestRunCancel } from "./run-cancellation";
import { timeOutExpiredRuns } from "./run-timeouts";
import { runActivities } from "./schema";
import { createControlPlaneTable, openDurableWorkflowDb } from "./testing";

const HOUR = 3_600_000;
const NOW = new Date("2026-03-10T12:00:00.000Z");
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR).toISOString();
/** The execution timeout the seeded runs carry unless they opt out: 72 h. */
const TIMEOUT_SEC = 72 * 3600;

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const openDb = () => {
  const opened = openDurableWorkflowDb();
  createControlPlaneTable(opened.raw, runActivities);
  return opened;
};

const seed = (
  raw: DatabaseSync,
  run: {
    readonly id: string;
    readonly status: string;
    readonly createdAt: string;
    readonly parent?: string;
    /** The run's execution timeout in seconds; null for none. */
    readonly timeoutSec?: number | null;
  },
): void => {
  const worker = run.status === "running" ? "w1" : null;
  raw
    .prepare(
      `INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, current_stage,
         leased_by_worker, lease_expires_at, attempts, parent_run_id, execution_timeout_sec, created_at, updated_at)
       VALUES (?, 'f1', 'q1', 'Run', ?, '{}', ?, 'render', ?, ?, 1, ?, ?, ?, ?)`,
    )
    .run(
      run.id,
      `sha_${run.id}`,
      run.status,
      worker,
      worker ? "2099-01-01T00:00:00Z" : null,
      run.parent ?? null,
      run.timeoutSec === undefined ? TIMEOUT_SEC : run.timeoutSec,
      run.createdAt,
      run.createdAt,
    );
};

const RunRow = Schema.Struct({ status: Schema.String, leased_by_worker: Schema.NullOr(Schema.String) });
const runRow = (raw: DatabaseSync, id: string) =>
  Schema.decodeUnknownSync(RunRow)(
    raw.prepare(`SELECT status, leased_by_worker FROM factory_runs WHERE id = ?`).get(id),
  );

const EventRows = Schema.Array(
  Schema.Struct({ event_type: Schema.String, actor: Schema.String, payload_json: Schema.String }),
);
const EventPayload = Schema.fromJsonString(
  Schema.Struct({ fromStatus: Schema.String, toStatus: Schema.String, kind: Schema.String, reason: Schema.String }),
);
const timeoutEventsOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(EventRows)(
    raw
      .prepare(
        `SELECT event_type, actor, payload_json FROM factory_events WHERE run_id = ? AND event_type = 'run_timed_out'`,
      )
      .all(runId),
  ).map(({ actor, payload_json }) => ({ actor, ...Schema.decodeUnknownSync(EventPayload)(payload_json) }));

const sweep = (db: ReturnType<typeof openDb>["db"], batchSize = 100) =>
  run(timeOutExpiredRuns(db, { now: NOW, batchSize }));

const OPEN = ["queued", "running", "sleeping", "paused", "waiting-human-review"] as const;

describe("run timeouts", () => {
  // @spec INV-DUR-010
  it("times out every open run past its own execution timeout, whatever it is doing, off its worker, with reason execution_timeout", async () => {
    const { raw, db } = openDb();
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

    const out = await sweep(db);

    expect([...out.timedOutRunIds].sort()).toEqual(OPEN.flatMap((status) => [`old-${status}`, `due-${status}`]).sort());
    for (const status of OPEN) {
      expect(runRow(raw, `old-${status}`)).toEqual({ status: "timed_out", leased_by_worker: null });
      expect(timeoutEventsOf(raw, `old-${status}`)).toEqual([
        {
          actor: "system:run_timeout",
          fromStatus: status,
          toStatus: "timed_out",
          kind: "timeout",
          reason: "execution_timeout",
        },
      ]);
      expect(runRow(raw, `due-${status}`).status).toBe("timed_out");
      expect(runRow(raw, `young-${status}`).status).toBe(status);
      expect(runRow(raw, `unbounded-${status}`).status).toBe(status);
    }
    for (const status of ["passed", "failed", "rejected", "cancelled", "terminated", "timed_out"]) {
      expect(runRow(raw, `done-${status}`).status).toBe(status);
      expect(timeoutEventsOf(raw, `done-${status}`)).toEqual([]);
    }
    expect(await sweep(db)).toEqual({ timedOutRunIds: [], events: [] });
  });

  // @spec INV-DUR-010
  it("counts a resumed run's age from its latest reset", async () => {
    const { raw, db } = openDb();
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
    await sweep(db);
    expect(runRow(raw, "resumed").status).toBe("queued");
    expect(runRow(raw, "busy").status).toBe("timed_out");
  });

  // @spec INV-DUR-010
  // @spec INV-DUR-008
  it("closes a timed-out run's scope: its open activities are cancelled and the runs below it asked to cancel", async () => {
    const { raw, db } = openDb();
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

    const out = await sweep(db);

    // The attempt under way records that it was the timeout that ended it.
    expect(raw.prepare(`SELECT status, output_json FROM run_activities WHERE id = 'att'`).get()).toEqual({
      status: "timed_out",
      output_json: JSON.stringify({ outcome: "timed_out" }),
    });
    expect(out.timedOutRunIds).toEqual(["parent"]);
    expect(raw.prepare(`SELECT status FROM run_activities WHERE id = 'a1'`).get()).toEqual({ status: "cancelled" });
    expect(runRow(raw, "child").status).toBe("cancelled");
    expect(runRow(raw, "busy")).toEqual({ status: "running", leased_by_worker: "w1" });
    expect(raw.prepare(`SELECT signal_name, status FROM workflow_signals WHERE run_id = 'busy'`).all()).toEqual([
      { signal_name: "__cancel", status: "delivered" },
    ]);
    expect(out.events.map((event) => [event.runId, event.eventType])).toEqual([
      ["busy", "run_cancel_requested"],
      ["child", "run_cancelled"],
      ["parent", "run_timed_out"],
    ]);
  });

  // @spec INV-DUR-010
  it("times out at most a batch per call, earliest deadline first", async () => {
    const { raw, db } = openDb();
    for (const [id, hours] of [
      ["c", 80],
      ["a", 100],
      ["b", 90],
    ] as const) {
      seed(raw, { id, status: "queued", createdAt: hoursAgo(hours) });
    }
    const first = await sweep(db, 2);
    expect(first.timedOutRunIds).toEqual(["a", "b"]);
    expect(runRow(raw, "c").status).toBe("queued");
    // A run cancelled meanwhile is never timed out afterwards.
    await run(requestRunCancel(db, { runId: "c", actor: "alice", at: NOW.toISOString() }));
    expect((await sweep(db)).timedOutRunIds).toEqual([]);
  });
});
