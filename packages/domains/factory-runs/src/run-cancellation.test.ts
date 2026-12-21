import type { DatabaseSync } from "node:sqlite";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { makeDurableWorkflow } from "./durable-workflow";
import { finishCancelRequest, requestRunCancel, terminateRun } from "./run-cancellation";
import { MAX_WORKFLOW_DEPTH } from "./run-scope";
import { CLEAR_RUN_LEASE, transitionRun } from "./run-state-machine";
import { runActivities } from "./schema.control-plane";
import { codeOf, createControlPlaneTable, openDurableWorkflowDb, signalLimits } from "./testing";

const AT = "2026-03-01T10:00:00.000Z";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const failureCode = <A, E extends { readonly code: string }>(effect: Effect.Effect<A, E>) => run(codeOf(effect));

const openDb = () => {
  const opened = openDurableWorkflowDb();
  createControlPlaneTable(opened.raw, runActivities);
  return opened;
};

const seed = (
  raw: DatabaseSync,
  run: { readonly id: string; readonly status: string; readonly parent?: string; readonly worker?: string | null },
): void => {
  const worker = run.worker === undefined ? (run.status === "running" ? "w1" : null) : run.worker;
  raw
    .prepare(
      `INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, current_stage,
         leased_by_worker, lease_expires_at, attempts, parent_run_id, created_at, updated_at)
       VALUES (?, 'f1', 'q1', 'Run', ?, '{}', ?, 'render', ?, ?, 1, ?, ?, ?)`,
    )
    .run(
      run.id,
      `sha_${run.id}`,
      run.status,
      worker,
      worker ? "2099-01-01T00:00:00Z" : null,
      run.parent ?? null,
      AT,
      AT,
    );
};

const seedActivity = (raw: DatabaseSync, id: string, runId: string, status: string): void => {
  raw
    .prepare(
      `INSERT INTO run_activities (id, run_id, stage_id, activity_name, attempt, status, cost_millicents, scheduled_at,
         created_at, updated_at)
       VALUES (?, ?, 'render', 'render', 1, ?, 0, ?, ?, ?)`,
    )
    .run(id, runId, status, AT, AT, AT);
};

const RunRow = Schema.Struct({
  status: Schema.String,
  leased_by_worker: Schema.NullOr(Schema.String),
  lease_expires_at: Schema.NullOr(Schema.String),
});
const runRow = (raw: DatabaseSync, id: string) =>
  Schema.decodeUnknownSync(RunRow)(
    raw.prepare(`SELECT status, leased_by_worker, lease_expires_at FROM factory_runs WHERE id = ?`).get(id),
  );

const SignalRows = Schema.Array(
  Schema.Struct({
    signal_name: Schema.String,
    status: Schema.String,
    sender: Schema.String,
    note: Schema.NullOr(Schema.String),
  }),
);
const signalsOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(SignalRows)(
    raw
      .prepare(`SELECT signal_name, status, sender, note FROM workflow_signals WHERE run_id = ? ORDER BY rowid`)
      .all(runId),
  );

const EventRows = Schema.Array(
  Schema.Struct({ event_type: Schema.String, actor: Schema.String, payload_json: Schema.String }),
);
const EventPayload = Schema.fromJsonString(
  Schema.Struct({
    fromStatus: Schema.optionalKey(Schema.String),
    toStatus: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
    cancelledActivities: Schema.optionalKey(Schema.Number),
  }),
);
const eventsOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(EventRows)(
    raw
      .prepare(`SELECT event_type, actor, payload_json FROM factory_events WHERE run_id = ? ORDER BY rowid`)
      .all(runId),
  ).map(({ event_type, actor, payload_json }) => ({
    type: event_type,
    actor,
    ...Schema.decodeUnknownSync(EventPayload)(payload_json),
  }));

const StatusRows = Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String }));
const activityStatuses = (raw: DatabaseSync, runId: string) =>
  Object.fromEntries(
    Schema.decodeUnknownSync(StatusRows)(
      raw.prepare(`SELECT id, status FROM run_activities WHERE run_id = ? ORDER BY id`).all(runId),
    ).map((row) => [row.id, row.status]),
  );

const cancel = (db: ReturnType<typeof openDb>["db"], runId: string, reason = "operator changed their mind") =>
  requestRunCancel(db, { runId, actor: "alice", reason, at: AT });

describe("run cancellation", () => {
  // @spec INV-DUR-007
  it("cancels a queued, sleeping, paused or review-held run at once, off any worker, naming actor and reason", async () => {
    for (const status of ["queued", "sleeping", "paused", "waiting-human-review"]) {
      const { raw, db } = openDb();
      seed(raw, { id: "r1", status, worker: "w1" });
      const out = await run(cancel(db, "r1"));
      expect(out.status).toBe("cancelled");
      expect(runRow(raw, "r1")).toEqual({ status: "cancelled", leased_by_worker: null, lease_expires_at: null });
      expect(eventsOf(raw, "r1")).toEqual([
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
  });

  // @spec INV-DUR-007
  it("supersedes a review-held run's pending gate and times out its approval waiter in the cancel", async () => {
    const { raw, db } = openDb();
    seed(raw, { id: "r1", status: "running" });
    const workflow = makeDurableWorkflow(db);
    const gate = await run(
      workflow.enterApprovalGate({
        runId: "r1",
        factoryId: "f1",
        gateId: "review",
        verdict: { action: "needs_human_approve", reason: "score below threshold" },
      }),
    );
    expect(gate.status).toBe("suspended");
    expect(runRow(raw, "r1").status).toBe("waiting-human-review");

    await run(cancel(db, "r1"));
    expect(runRow(raw, "r1").status).toBe("cancelled");
    expect(await run(workflow.listPendingApprovals())).toEqual([]);
    expect(signalsOf(raw, "r1").map((signal) => signal.status)).toEqual(["timed_out"]);
  });

  // @spec INV-DUR-007
  it("records one durable cancel request on a running run and leaves its lease in place", async () => {
    const { raw, db } = openDb();
    seed(raw, { id: "r1", status: "running" });
    seedActivity(raw, "a1", "r1", "running");
    const before = runRow(raw, "r1");

    const first = await run(cancel(db, "r1"));
    expect(first).toMatchObject({ status: "cancel_requested", fromStatus: "running", duplicate: false });
    const second = await run(cancel(db, "r1", "asked again"));
    expect(second).toMatchObject({ status: "cancel_requested", duplicate: true, events: [] });
    expect(second.status === "cancel_requested" && first.status === "cancel_requested" && second.signal.id).toBe(
      first.status === "cancel_requested" && first.signal.id,
    );

    expect(runRow(raw, "r1")).toEqual(before);
    expect(signalsOf(raw, "r1")).toEqual([
      { signal_name: "__cancel", status: "delivered", sender: "alice", note: "operator changed their mind" },
    ]);
    expect(eventsOf(raw, "r1")).toEqual([
      { type: "run_cancel_requested", actor: "alice", reason: "operator changed their mind" },
    ]);
    // The run is still running: its activities are left to the worker until the attempt completes.
    expect(activityStatuses(raw, "r1")).toEqual({ a1: "running" });
  });

  // @spec INV-DUR-007
  it("closes a cancel-requested run when its attempt completes: the request is consumed and its scope closed", async () => {
    const { raw, db } = openDb();
    seed(raw, { id: "r1", status: "running" });
    seed(raw, { id: "c1", status: "queued", parent: "r1" });
    seedActivity(raw, "a1", "r1", "running");
    await run(cancel(db, "r1"));

    // The completion moves the run to cancelled, where its children follow their parent-close
    // policy (INV-DUR-026), and then finishes the request in the same transaction.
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
    const request = finishCancelRequest(db, "r1", AT);
    expect(request).toMatchObject({ sender: "alice", note: "operator changed their mind" });
    expect(signalsOf(raw, "r1").map((signal) => signal.status)).toEqual(["consumed"]);
    expect(activityStatuses(raw, "r1")).toEqual({ a1: "cancelled" });
    expect(runRow(raw, "c1").status).toBe("cancelled");
    expect(completion.ok && completion.relatedEvents.map((event) => [event.runId, event.eventType])).toEqual([
      ["c1", "run_cancelled"],
    ]);
  });

  // @spec INV-DUR-007
  it("refuses to cancel a finished run with conflict and an unknown run with not_found, writing nothing", async () => {
    const { raw, db } = openDb();
    for (const status of ["passed", "failed", "rejected", "cancelled", "terminated", "timed_out"]) {
      seed(raw, { id: status, status });
      expect(await failureCode(cancel(db, status))).toBe("conflict");
      expect(runRow(raw, status).status).toBe(status);
      expect(eventsOf(raw, status)).toEqual([]);
      expect(signalsOf(raw, status)).toEqual([]);
    }
    expect(await failureCode(cancel(db, "missing"))).toBe("not_found");
  });

  // @spec INV-DUR-007
  it("refuses a client signal or await that uses the reserved __ prefix, storing nothing", async () => {
    const { raw, db } = openDb();
    seed(raw, { id: "r1", status: "running" });
    const workflow = makeDurableWorkflow(db);
    for (const signalName of ["__cancel", " __cancel", "__anything"]) {
      expect(await failureCode(workflow.sendSignal({ runId: "r1", signalName, limits: signalLimits }))).toBe(
        "bad_request",
      );
      expect(await failureCode(workflow.awaitSignal({ runId: "r1", signalName, awaiter: { workerId: "w1", attempt: 1 } }))).toBe(
        "bad_request",
      );
    }
    expect(signalsOf(raw, "r1")).toEqual([]);

    // A worker awaiting the run's cancel request would consume it: it stays pending.
    await run(cancel(db, "r1"));
    expect(
      await failureCode(workflow.awaitSignal({ runId: "r1", signalName: "__cancel", awaiter: { workerId: "w1", attempt: 1 } })),
    ).toBe("bad_request");
    expect(signalsOf(raw, "r1").map((signal) => signal.status)).toEqual(["delivered"]);
  });
});

describe("cancellation propagation", () => {
  // @spec INV-DUR-008
  it("cancels the run's open activities and every open run below it, in the cancel's transaction", async () => {
    const { raw, db } = openDb();
    seed(raw, { id: "root", status: "queued" });
    seedActivity(raw, "a1", "root", "scheduled");
    seedActivity(raw, "a2", "root", "running");
    seedActivity(raw, "a3", "root", "completed");
    seedActivity(raw, "a4", "root", "failed");
    seed(raw, { id: "child", status: "queued", parent: "root" });
    seedActivity(raw, "c1", "child", "scheduled");
    seed(raw, { id: "done", status: "passed", parent: "root" });
    seed(raw, { id: "grandchild", status: "running", parent: "child" });
    seed(raw, { id: "great", status: "sleeping", parent: "grandchild" });

    const out = await run(cancel(db, "root"));

    expect(activityStatuses(raw, "root")).toEqual({ a1: "cancelled", a2: "cancelled", a3: "completed", a4: "failed" });
    expect(activityStatuses(raw, "child")).toEqual({ c1: "cancelled" });
    expect(runRow(raw, "child").status).toBe("cancelled");
    expect(runRow(raw, "done").status).toBe("passed");
    // A running descendant keeps its worker and gets a cancel request, as a direct cancel would.
    expect(runRow(raw, "grandchild")).toMatchObject({ status: "running", leased_by_worker: "w1" });
    expect(signalsOf(raw, "grandchild")).toEqual([
      { signal_name: "__cancel", status: "delivered", sender: "alice", note: "parent_closed" },
    ]);
    expect(runRow(raw, "great").status).toBe("cancelled");
    expect(eventsOf(raw, "root")).toEqual([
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
  });

  // @spec INV-DUR-008
  it("stops at MAX_WORKFLOW_DEPTH levels and visits each run once when parent links loop", async () => {
    const { raw, db } = openDb();
    seed(raw, { id: "d0", status: "queued" });
    for (let depth = 1; depth <= MAX_WORKFLOW_DEPTH + 1; depth += 1) {
      seed(raw, { id: `d${depth}`, status: "queued", parent: `d${depth - 1}` });
    }
    await run(cancel(db, "d0"));
    expect(runRow(raw, `d${MAX_WORKFLOW_DEPTH}`).status).toBe("cancelled");
    expect(runRow(raw, `d${MAX_WORKFLOW_DEPTH + 1}`).status).toBe("queued");

    seed(raw, { id: "x", status: "queued", parent: "y" });
    seed(raw, { id: "y", status: "running", parent: "x" });
    await run(cancel(db, "x"));
    expect(runRow(raw, "x").status).toBe("cancelled");
    expect(signalsOf(raw, "y")).toHaveLength(1);
  });

  // @spec INV-DUR-008
  it("rolls the whole cancel back when propagation fails, leaving run, activities and children unchanged", async () => {
    const { raw, db } = openDb();
    seed(raw, { id: "root", status: "queued" });
    seedActivity(raw, "a1", "root", "scheduled");
    seed(raw, { id: "child", status: "queued", parent: "root" });
    raw.exec(`CREATE TRIGGER refuse_child BEFORE UPDATE ON factory_runs WHEN OLD.id = 'child'
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);

    expect(await failureCode(cancel(db, "root"))).toBe("db_error");
    expect(runRow(raw, "root").status).toBe("queued");
    expect(activityStatuses(raw, "root")).toEqual({ a1: "scheduled" });
    expect(eventsOf(raw, "root")).toEqual([]);
  });
});

describe("run termination", () => {
  // @spec INV-DUR-009
  it("terminates a running run at once, clears its lease and records actor and reason in its event", async () => {
    const { raw, db } = openDb();
    seed(raw, { id: "r1", status: "running" });
    seedActivity(raw, "a1", "r1", "running");
    await run(cancel(db, "r1"));

    const out = await run(terminateRun(db, { runId: "r1", actor: "bob", reason: "runaway spend", at: AT }));
    expect(out.fromStatus).toBe("running");
    expect(runRow(raw, "r1")).toEqual({ status: "terminated", leased_by_worker: null, lease_expires_at: null });
    expect(eventsOf(raw, "r1")).toEqual([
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
  });

  // @spec INV-DUR-009
  // @spec INV-DUR-008
  it("terminates any open run, requests cancellation below it, and refuses a second termination", async () => {
    for (const status of ["queued", "sleeping", "paused", "waiting-human-review"]) {
      const { raw, db } = openDb();
      seed(raw, { id: "r1", status });
      seed(raw, { id: "c1", status: "queued", parent: "r1" });
      await run(terminateRun(db, { runId: "r1", actor: "bob", reason: "stop", at: AT }));
      expect(runRow(raw, "r1").status).toBe("terminated");
      expect(runRow(raw, "c1").status).toBe("cancelled");

      expect(await failureCode(terminateRun(db, { runId: "r1", actor: "bob", at: AT }))).toBe("conflict");
      expect(eventsOf(raw, "r1").map((event) => event.type)).toEqual(["run_terminated"]);
    }
    const { db } = openDb();
    expect(await failureCode(terminateRun(db, { runId: "missing", actor: "bob", at: AT }))).toBe("not_found");
  });
});
