import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { makeDurableWorkflow } from "./durable-workflow";
import { requestRunCancel, terminateRun } from "./run-cancellation";
import { closeRunScope, MAX_WORKFLOW_DEPTH, pendingCancelRequest } from "./run-scope";
import { CLEAR_RUN_LEASE, transitionRun } from "./run-state-machine";
import {
  eventsOf,
  failureCode,
  holdAtReview,
  openDurableWorkflowDb,
  runState,
  seedRun,
  signalLimits,
  signalsOf,
} from "./testing";

const AT = "2026-03-01T10:00:00.000Z";

const seedActivity = (raw: DatabaseSync, id: string, runId: string, status: string): void => {
  raw
    .prepare(
      `INSERT INTO run_activities (id, run_id, stage_id, activity_name, attempt, status, cost_millicents, scheduled_at,
         created_at, updated_at)
       VALUES (?, ?, 'render', 'render', 1, ?, 0, ?, ?, ?)`,
    )
    .run(id, runId, status, AT, AT, AT);
};

const StatusRows = Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String }));
const activityStatuses = (raw: DatabaseSync, runId: string) =>
  Object.fromEntries(
    Schema.decodeUnknownSync(StatusRows)(
      raw.prepare(`SELECT id, status FROM run_activities WHERE run_id = ? ORDER BY id`).all(runId),
    ).map((row) => [row.id, row.status]),
  );

const cancel = (db: ReturnType<typeof openDurableWorkflowDb>["db"], runId: string, reason = "operator changed their mind") =>
  requestRunCancel(db, { runId, actor: "alice", reason, at: AT });

describe("run cancellation", () => {
  // @spec INV-DUR-007
  it.effect("cancels a queued, sleeping, paused or review-held run at once, off any worker, naming actor and reason", () => Effect.gen(function* () {
    for (const status of ["queued", "sleeping", "paused", "waiting-human-review"]) {
      const { raw, db } = openDurableWorkflowDb();
      seedRun(raw, { id: "r1", status });
      const out = yield* cancel(db, "r1");
      expect(out.status).toBe("cancelled");
      expect(runState(raw, "r1")).toMatchObject({ status: "cancelled", leased_by_worker: null, lease_expires_at: null });
      expect(eventsOf(raw, "r1")).toMatchObject([
        {
          type: "run_cancelled",
          actor: "alice",
          fromStatus: status,
          toStatus: "cancelled",
          reason: "operator changed their mind",
          cancelledActivities: 0,
        },
      ]);
      expect(signalsOf(raw, "r1")).toEqual([]);
    }
  }));

  // @spec INV-DUR-007, INV-DUR-008
  it.effect("supersedes a review-held run's pending gate and times out its approval waiter in the cancel", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1", status: "running" });
    const workflow = makeDurableWorkflow(db);
    expect(holdAtReview(db, { runId: "r1", gateId: "review" })).not.toBe("");
    expect(runState(raw, "r1").status).toBe("waiting-human-review");

    yield* cancel(db, "r1");
    expect(runState(raw, "r1").status).toBe("cancelled");
    expect(yield* workflow.listPendingApprovals()).toEqual([]);
    expect(signalsOf(raw, "r1").map((signal) => signal.status)).toEqual(["timed_out"]);
  }));

  // @spec INV-DUR-007
  it.effect("records one durable cancel request on a running run and leaves its lease in place", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1", status: "running" });
    seedActivity(raw, "a1", "r1", "running");
    const before = runState(raw, "r1");

    const first = yield* cancel(db, "r1");
    expect(first).toMatchObject({ status: "cancel_requested", fromStatus: "running", duplicate: false });
    const second = yield* cancel(db, "r1", "asked again");
    expect(second).toMatchObject({ status: "cancel_requested", duplicate: true, events: [] });
    expect(second.status === "cancel_requested" && first.status === "cancel_requested" && second.signal.id).toBe(
      first.status === "cancel_requested" && first.signal.id,
    );

    expect(runState(raw, "r1")).toEqual(before);
    expect(signalsOf(raw, "r1")).toEqual([
      { signal_name: "__cancel", status: "delivered", sender: "alice", note: "operator changed their mind" },
    ]);
    expect(eventsOf(raw, "r1")).toMatchObject([
      { type: "run_cancel_requested", actor: "alice", reason: "operator changed their mind" },
    ]);
    // The run is still running: its activities are left to the worker until the attempt completes.
    expect(activityStatuses(raw, "r1")).toEqual({ a1: "running" });
  }));

  // @spec INV-DUR-007, INV-DUR-008
  it.effect("closes a cancel-requested run when its attempt completes: the request is consumed and its scope closed", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1", status: "running" });
    seedRun(raw, { id: "c1", status: "queued", parent: "r1" });
    seedActivity(raw, "a1", "r1", "running");
    yield* cancel(db, "r1");

    // The completion moves the run to cancelled, where its children follow their parent-close
    // policy (INV-DUR-026), and then closes its scope in the same transaction.
    const completion = transitionRun(db, {
      runId: "r1",
      from: ["running"],
      to: "cancelled",
      kind: "complete",
      actor: "alice",
      reason: "operator changed their mind",
      set: CLEAR_RUN_LEASE,
      at: AT,
    });
    expect(pendingCancelRequest(db, "r1")).toMatchObject({ sender: "alice", note: "operator changed their mind" });
    closeRunScope(db, "r1", AT);
    expect(signalsOf(raw, "r1").map((signal) => signal.status)).toEqual(["consumed"]);
    expect(activityStatuses(raw, "r1")).toEqual({ a1: "cancelled" });
    expect(runState(raw, "c1").status).toBe("cancelled");
    expect(completion.ok && completion.relatedEvents.map((event) => [event.runId, event.eventType])).toEqual([
      ["c1", "run_cancelled"],
    ]);
  }));

  // @spec INV-DUR-007
  it.effect("refuses to cancel a finished run with conflict and an unknown run with not_found, writing nothing", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    for (const status of ["passed", "failed", "rejected", "cancelled", "terminated", "timed_out"]) {
      seedRun(raw, { id: status, status });
      expect(yield* failureCode(cancel(db, status))).toBe("conflict");
      expect(runState(raw, status).status).toBe(status);
      expect(eventsOf(raw, status)).toEqual([]);
      expect(signalsOf(raw, status)).toEqual([]);
    }
    expect(yield* failureCode(cancel(db, "missing"))).toBe("not_found");
  }));

  // @spec INV-DUR-007
  it.effect("refuses a client signal that uses the reserved __ prefix, storing nothing", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1", status: "running" });
    const workflow = makeDurableWorkflow(db);
    for (const signalName of ["__cancel", " __cancel", "__anything"]) {
      expect(yield* failureCode(workflow.sendSignal({ runId: "r1", signalName, limits: signalLimits }))).toBe(
        "bad_request",
      );
    }
    expect(signalsOf(raw, "r1")).toEqual([]);
  }));
});

describe("cancellation propagation", () => {
  // @spec INV-DUR-008, INV-DUR-026
  it.effect("cancels the run's open activities and every open run below it, in the cancel's transaction", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "root", status: "queued" });
    seedActivity(raw, "a1", "root", "scheduled");
    seedActivity(raw, "a2", "root", "running");
    seedActivity(raw, "a3", "root", "completed");
    seedActivity(raw, "a4", "root", "failed");
    seedRun(raw, { id: "child", status: "queued", parent: "root" });
    seedActivity(raw, "c1", "child", "scheduled");
    seedRun(raw, { id: "done", status: "passed", parent: "root" });
    seedRun(raw, { id: "grandchild", status: "running", parent: "child" });
    seedRun(raw, { id: "great", status: "sleeping", parent: "grandchild" });

    const out = yield* cancel(db, "root");

    expect(activityStatuses(raw, "root")).toEqual({ a1: "cancelled", a2: "cancelled", a3: "completed", a4: "failed" });
    expect(activityStatuses(raw, "child")).toEqual({ c1: "cancelled" });
    expect(runState(raw, "child").status).toBe("cancelled");
    expect(runState(raw, "done").status).toBe("passed");
    // A running descendant keeps its worker and gets a cancel request, as a direct cancel would.
    expect(runState(raw, "grandchild")).toMatchObject({ status: "running", leased_by_worker: "w1" });
    expect(signalsOf(raw, "grandchild")).toEqual([
      { signal_name: "__cancel", status: "delivered", sender: "alice", note: "parent_closed" },
    ]);
    expect(runState(raw, "great").status).toBe("cancelled");
    expect(eventsOf(raw, "root")).toMatchObject([
      {
        type: "run_cancelled",
        actor: "alice",
        fromStatus: "queued",
        toStatus: "cancelled",
        reason: "operator changed their mind",
        cancelledActivities: 2,
      },
    ]);
    expect(eventsOf(raw, "child")).toMatchObject([
      { type: "run_cancelled", reason: "parent_closed", cancelledActivities: 1 },
    ]);
    expect(out.events.map((event) => [event.runId, event.eventType])).toEqual([
      ["child", "run_cancelled"],
      ["grandchild", "run_cancel_requested"],
      ["great", "run_cancelled"],
      ["root", "run_cancelled"],
    ]);
  }));

  // @spec INV-DUR-026
  it.effect("stops at MAX_WORKFLOW_DEPTH levels and visits each run once when parent links loop", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "d0", status: "queued" });
    for (let depth = 1; depth <= MAX_WORKFLOW_DEPTH + 1; depth += 1) {
      seedRun(raw, { id: `d${depth}`, status: "queued", parent: `d${depth - 1}` });
    }
    yield* cancel(db, "d0");
    expect(runState(raw, `d${MAX_WORKFLOW_DEPTH}`).status).toBe("cancelled");
    expect(runState(raw, `d${MAX_WORKFLOW_DEPTH + 1}`).status).toBe("queued");

    seedRun(raw, { id: "x", status: "queued", parent: "y" });
    seedRun(raw, { id: "y", status: "running", parent: "x" });
    yield* cancel(db, "x");
    expect(runState(raw, "x").status).toBe("cancelled");
    expect(signalsOf(raw, "y")).toHaveLength(1);
  }));

  // @spec INV-DUR-008
  it.effect("rolls the whole cancel back when propagation fails, leaving run, activities and children unchanged", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "root", status: "queued" });
    seedActivity(raw, "a1", "root", "scheduled");
    seedRun(raw, { id: "child", status: "queued", parent: "root" });
    raw.exec(`CREATE TRIGGER refuse_child BEFORE UPDATE ON factory_runs WHEN OLD.id = 'child'
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);

    expect(yield* failureCode(cancel(db, "root"))).toBe("db_error");
    expect(runState(raw, "root").status).toBe("queued");
    expect(activityStatuses(raw, "root")).toEqual({ a1: "scheduled" });
    expect(eventsOf(raw, "root")).toEqual([]);
  }));
});

describe("run termination", () => {
  // @spec INV-DUR-009
  it.effect("terminates a running run at once, clears its lease and records actor and reason in its event", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1", status: "running" });
    seedActivity(raw, "a1", "r1", "running");
    yield* cancel(db, "r1");

    const out = yield* terminateRun(db, { runId: "r1", actor: "bob", reason: "runaway spend", at: AT });
    expect(out.fromStatus).toBe("running");
    expect(runState(raw, "r1")).toMatchObject({ status: "terminated", leased_by_worker: null, lease_expires_at: null });
    expect(eventsOf(raw, "r1")).toMatchObject([
      { type: "run_cancel_requested", actor: "alice", reason: "operator changed their mind" },
      {
        type: "run_terminated",
        actor: "bob",
        fromStatus: "running",
        toStatus: "terminated",
        reason: "runaway spend",
        cancelledActivities: 1,
      },
    ]);
    // The earlier cancel request is spent with the run.
    expect(signalsOf(raw, "r1").map((signal) => signal.status)).toEqual(["consumed"]);
  }));

  // @spec INV-DUR-009
  // @spec INV-DUR-008
  it.effect("terminates any open run, requests cancellation below it, and refuses a second termination", () => Effect.gen(function* () {
    for (const status of ["queued", "sleeping", "paused", "waiting-human-review"]) {
      const { raw, db } = openDurableWorkflowDb();
      seedRun(raw, { id: "r1", status });
      seedRun(raw, { id: "c1", status: "queued", parent: "r1" });
      yield* terminateRun(db, { runId: "r1", actor: "bob", reason: "stop", at: AT });
      expect(runState(raw, "r1").status).toBe("terminated");
      expect(runState(raw, "c1").status).toBe("cancelled");

      expect(yield* failureCode(terminateRun(db, { runId: "r1", actor: "bob", at: AT }))).toBe("conflict");
      expect(eventsOf(raw, "r1").map((event) => event.type)).toEqual(["run_terminated"]);
    }
    const { db } = openDurableWorkflowDb();
    expect(yield* failureCode(terminateRun(db, { runId: "missing", actor: "bob", at: AT }))).toBe("not_found");
  }));
});
