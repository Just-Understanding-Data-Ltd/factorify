import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { ControlPlaneError } from "@factorify/runtime";
import type { ParentClosePolicy } from "@factorify/sdk/protocol";
import { endedAttempts, openAttempt } from "./run-attempts";
import { requestRunCancel, terminateRun } from "./run-cancellation";
import { makeRunHierarchy, spawnChildRun, type ChildRunSpawn } from "./run-hierarchy";
import { MAX_WORKFLOW_DEPTH } from "./run-scope";
import { transitionRun, type RunTransitionResult } from "./run-state-machine";
import { OPEN_RUN_STATUSES, TERMINAL_RUN_STATUSES } from "./run-status";
import { timeOutExpiredRuns } from "./run-timeouts";
import { eventsOf, failureCode, openDurableWorkflowDb, runState, signalsOf } from "./testing";

const AT = "2026-12-21T10:00:00.000Z";

const openDb = () => {
  const opened = openDurableWorkflowDb();
  opened.raw.prepare(`INSERT INTO factories (id, version, workflow_name, workflow_version) VALUES ('f1', '1.0.0', 'article', 1)`).run();
  return opened;
};

const seedParent = (raw: DatabaseSync, run: { readonly id: string; readonly status?: string; readonly depth?: number }) => {
  raw
    .prepare(
      `INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, depth, created_at, updated_at)
       VALUES (?, 'f1', 'default', 'Parent', ?, '{}', ?, ?, 'then', 'then')`,
    )
    .run(run.id, `sha_${run.id}`, run.status ?? "running", run.depth ?? 0);
};

const CountRow = Schema.Struct({ runs: Schema.Number, activities: Schema.Number });

/** How many runs and activities the database holds. */
const counts = (raw: DatabaseSync) =>
  Schema.decodeUnknownSync(CountRow)(
    raw
      .prepare(`SELECT (SELECT COUNT(*) FROM factory_runs) AS runs, (SELECT COUNT(*) FROM run_activities) AS activities`)
      .get(),
  );

const spawnOf = (overrides: Partial<ChildRunSpawn> = {}): ChildRunSpawn => ({
  parentRunId: "run_p",
  parentStageId: "draft",
  factoryId: "f1",
  title: "Child",
  payloadJson: '{"scene":1}',
  at: AT,
  ...overrides,
});

const spawn = (
  db: ReturnType<typeof openDb>["db"],
  input: ChildRunSpawn,
  maxChildrenPerRun = 100,
  defaultParentClosePolicy: ParentClosePolicy = "request_cancel",
) =>
  spawnChildRun(db, input, {
    maxChildrenPerRun,
    defaultParentClosePolicy,
    resolveArm: (_factoryId, armId) => ({ armId, config: {}, why: {} }),
    ensureQueue: () => undefined,
  });

const refusal = (result: ReturnType<typeof spawn>) => (result instanceof ControlPlaneError ? result.code : "spawned");

const childOf = (result: ReturnType<typeof spawn>) => {
  if (result instanceof ControlPlaneError) throw result;
  return result.child;
};

describe("child spawn bounds", () => {
  // @spec INV-DUR-022
  it("refuses a child below MAX_WORKFLOW_DEPTH with bad_request and creates no run and no activity", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_deep", depth: MAX_WORKFLOW_DEPTH });
    seedParent(raw, { id: "run_last", depth: MAX_WORKFLOW_DEPTH - 1 });
    const before = counts(raw);

    expect(refusal(spawn(db, spawnOf({ parentRunId: "run_deep" })))).toBe("bad_request");
    expect(counts(raw)).toEqual(before);

    expect(childOf(spawn(db, spawnOf({ parentRunId: "run_last" }))).depth).toBe(MAX_WORKFLOW_DEPTH);
  });

  // @spec INV-DUR-022
  it("refuses a child beyond the configured maximum per parent with bad_request and creates nothing", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    spawn(db, spawnOf({ title: "One" }), 2);
    spawn(db, spawnOf({ title: "Two" }), 2);
    const before = counts(raw);

    expect(spawn(db, spawnOf({ title: "Three" }), 2)).toMatchObject({ code: "bad_request", message: 'Run "run_p" already has 2 child runs, the maximum of 2' });
    expect(counts(raw)).toEqual(before);
  });
});

describe("the workspace of a child", () => {
  const workspaceOf = (raw: DatabaseSync, id: string) => raw.prepare(`SELECT workspace_id AS w FROM factory_runs WHERE id = ?`).get(id)?.["w"];

  // @spec INV-DISPATCH-118
  it("is that of its parent, and that of a child of the child too, unless the start names another", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    seedParent(raw, { id: "run_free" });
    raw.prepare(`UPDATE factory_runs SET workspace_id = 'north' WHERE id = 'run_p'`).run();

    const child = childOf(spawn(db, spawnOf({ runId: "child" })));
    const grandchild = childOf(spawn(db, spawnOf({ parentRunId: child.childRunId, runId: "grandchild" })));
    const moved = childOf(spawn(db, spawnOf({ runId: "moved", title: "Elsewhere", workspaceId: "south" })));
    const below = childOf(spawn(db, spawnOf({ parentRunId: moved.childRunId, runId: "below" })));
    expect([child, grandchild, moved, below].map(({ childRunId }) => workspaceOf(raw, childRunId))).toEqual(["north", "north", "south", "south"]);

    // A parent that belongs to none gives none, and a child of it may still be put in one.
    const free = childOf(spawn(db, spawnOf({ parentRunId: "run_free", runId: "free" })));
    const placed = childOf(spawn(db, spawnOf({ parentRunId: "run_free", runId: "placed", title: "Placed", workspaceId: "south" })));
    expect([workspaceOf(raw, free.childRunId), workspaceOf(raw, placed.childRunId)]).toEqual([null, "south"]);
    // What the parent belongs to never changes.
    expect([workspaceOf(raw, "run_p"), workspaceOf(raw, "run_free")]).toEqual(["north", null]);
  });

  it("is refused when it cannot name one, and nothing is created", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    const before = counts(raw);
    expect(spawn(db, spawnOf({ workspaceId: "two words" }))).toMatchObject({ code: "bad_request", message: '"two words" cannot name a workspace: use 1 to 128 letters, digits and . _ - : @' });
    expect(counts(raw)).toEqual(before);
  });
});

describe("child execution timeout", () => {
  // @spec INV-DUR-010
  it("stores an opt-in executionTimeoutSec on the spawned child and none when it is absent", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_parent", depth: 0 });
    const bounded = childOf(spawn(db, spawnOf({ parentRunId: "run_parent", runId: "child_bounded", executionTimeoutSec: 600 })));
    const unbounded = childOf(spawn(db, spawnOf({ parentRunId: "run_parent", runId: "child_unbounded" })));
    const timeoutOf = (id: string) =>
      raw.prepare(`SELECT execution_timeout_sec AS t FROM factory_runs WHERE id = ?`).get(id)?.["t"];

    expect(timeoutOf(bounded.childRunId)).toBe(600);
    expect(timeoutOf(unbounded.childRunId)).toBeNull();
  });
});

describe("child spawn under a finished parent", () => {
  // @spec INV-DUR-023
  it("refuses a spawn under every terminal parent status with conflict and creates nothing", () => {
    const { raw, db } = openDb();
    for (const status of TERMINAL_RUN_STATUSES) seedParent(raw, { id: `run_${status}`, status });
    const before = counts(raw);

    for (const status of TERMINAL_RUN_STATUSES) {
      expect([status, refusal(spawn(db, spawnOf({ parentRunId: `run_${status}` })))]).toEqual([status, "conflict"]);
    }
    expect(counts(raw)).toEqual(before);

    for (const status of OPEN_RUN_STATUSES) seedParent(raw, { id: `run_${status}`, status });
    for (const status of OPEN_RUN_STATUSES) {
      expect([status, refusal(spawn(db, spawnOf({ parentRunId: `run_${status}` })))]).toEqual([status, "spawned"]);
    }
  });
});

describe("idempotent child spawn", () => {
  // @spec INV-DUR-024
  it("returns the existing child and activity when the same child runId is spawned again with the same input", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    const first = childOf(spawn(db, spawnOf({ runId: "run_child" })));
    const after = counts(raw);

    for (let i = 0; i < 3; i += 1) {
      expect(spawn(db, spawnOf({ runId: "run_child" }))).toEqual({ created: false, child: first });
    }
    expect(counts(raw)).toEqual(after);
  });

  // @spec INV-DUR-024, INV-DUR-023
  it("answers a repeated spawn after the parent has ended, and refuses a new child", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    const named = childOf(spawn(db, spawnOf({ runId: "run_child" })));
    const unnamed = childOf(spawn(db, spawnOf({ title: "Unnamed" })));
    const before = counts(raw);
    for (const status of TERMINAL_RUN_STATUSES) {
      putIn(raw, "run_p", status);
      expect(spawn(db, spawnOf({ runId: "run_child" })), status).toEqual({ created: false, child: named });
      expect(spawn(db, spawnOf({ title: "Unnamed" })), status).toEqual({ created: false, child: unnamed });
      expect(refusal(spawn(db, spawnOf({ runId: "run_other" }))), status).toBe("conflict");
    }
    expect(counts(raw)).toEqual(before);
  });

  // @spec INV-DUR-024
  it("returns the existing child when a spawn without runId repeats the parent, parent stage and input", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    const first = childOf(spawn(db, spawnOf()));
    const after = counts(raw);

    for (let i = 0; i < 3; i += 1) expect(childOf(spawn(db, spawnOf()))).toEqual(first);
    expect(counts(raw)).toEqual(after);

    // A finished child is still the answer: the retry does not start a second one.
    raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = ?`).run(first.childRunId);
    expect(childOf(spawn(db, spawnOf()))).toEqual({ ...first, status: "passed" });

    // Another stage or another input is another child.
    expect(childOf(spawn(db, spawnOf({ parentStageId: "render" }))).childRunId).not.toBe(first.childRunId);
    expect(childOf(spawn(db, spawnOf({ payloadJson: '{"scene":2}' }))).childRunId).not.toBe(first.childRunId);
    expect(counts(raw)).toEqual({ runs: after.runs + 2, activities: after.activities + 2 });
  });

  // @spec INV-DUR-024
  it("refuses the same child runId with a different input with conflict and changes nothing", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    seedParent(raw, { id: "run_q" });
    childOf(spawn(db, spawnOf({ runId: "run_child" })));
    const after = counts(raw);

    expect(refusal(spawn(db, spawnOf({ runId: "run_child", title: "Other" })))).toBe("conflict");
    expect(refusal(spawn(db, spawnOf({ runId: "run_child", payloadJson: "{}" })))).toBe("conflict");
    expect(refusal(spawn(db, spawnOf({ runId: "run_child", parentRunId: "run_q" })))).toBe("conflict");
    // A root run's id is not a child of this parent either.
    expect(refusal(spawn(db, spawnOf({ runId: "run_q" })))).toBe("conflict");
    expect(counts(raw)).toEqual(after);
  });
});

describe("the activities of child runs", () => {
  it.effect("are numbered within the parent's step, whatever attempts at the run itself were recorded, and read by step", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    raw
      .prepare(
        `INSERT INTO run_activities (id, run_id, stage_id, activity_name, activity_kind, attempt, status, scheduled_at, created_at, updated_at)
         VALUES ('act_claim', 'run_p', 'draft', 'attempt', 'attempt', 7, 'running', ?, ?, ?)`,
      )
      .run(AT, AT, AT);
    const one = childOf(spawn(db, spawnOf()));
    const two = childOf(spawn(db, spawnOf({ payloadJson: '{"scene":2}' })));
    const other = childOf(spawn(db, spawnOf({ parentStageId: "render" })));

    const activitiesOf = (stageId: string) =>
      Effect.map(makeRunHierarchy(db).listActivities("run_p", stageId), (rows) => rows
        .filter(({ activity_kind }) => activity_kind === "child_workflow")
        .map(({ id, attempt }) => [id, attempt]));
    expect(yield* activitiesOf("draft")).toEqual([[one.activityId, 1], [two.activityId, 2]]);
    expect(yield* activitiesOf("render")).toEqual([[other.activityId, 1]]);
  }));
});

const CLOSED_AT = "2027-06-01T00:00:00.000Z";

type TestDb = ReturnType<typeof openDb>["db"];

/** Put a run in `status`, held by worker w1 for attempt 1 when running. */
const putIn = (raw: DatabaseSync, runId: string, status: string): void => {
  const running = status === "running";
  raw
    .prepare(`UPDATE factory_runs SET status = ?, leased_by_worker = ?, lease_expires_at = ?, attempts = 1 WHERE id = ?`)
    .run(status, running ? "w1" : null, running ? "2099-01-01T00:00:00.000Z" : null, runId);
};

const ChildActivityRow = Schema.Struct({
  status: Schema.String,
  completed_at: Schema.NullOr(Schema.String),
  duration_ms: Schema.NullOr(Schema.Number),
  output_json: Schema.NullOr(Schema.String),
  failure_json: Schema.NullOr(Schema.String),
});
/** The parent's child_workflow activity that waits on this child. */
const activityOf = (raw: DatabaseSync, childRunId: string) =>
  Schema.decodeUnknownSync(ChildActivityRow)(
    raw
      .prepare(
        `SELECT status, completed_at, duration_ms, output_json, failure_json FROM run_activities
         WHERE child_run_id = ? AND activity_kind = 'child_workflow'`,
      )
      .get(childRunId),
  );

const eventTypesOf = (raw: DatabaseSync, runId: string) => eventsOf(raw, runId).map(({ type }) => type);

const PolicyRow = Schema.Struct({ parent_close_policy: Schema.NullOr(Schema.String) });
const policyOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(PolicyRow)(
    raw.prepare(`SELECT parent_close_policy FROM factory_runs WHERE id = ?`).get(runId),
  ).parent_close_policy;

const complete = (db: TestDb, runId: string, to: "passed" | "failed", kind: "complete" | "dead_letter" = "complete") =>
  transitionRun(db, { runId, from: ["running"], to, kind, actor: "worker:w1", at: CLOSED_AT });

const reject = (db: TestDb, runId: string) =>
  transitionRun(db, { runId, from: ["waiting-human-review"], to: "rejected", kind: "approval", actor: "alice", at: CLOSED_AT });

/** Give `runId` a one-day execution timeout and sweep at CLOSED_AT: only it has one, so only it times out. */
const timeOut = (db: TestDb, runId: string) => {
  db.run(sql`UPDATE factory_runs SET execution_timeout_sec = 86400 WHERE id = ${runId}`);
  return Effect.runSync(timeOutExpiredRuns(db, { now: new Date(CLOSED_AT), batchSize: 10 }));
};

/** Every way a run reaches a terminal status, from the status it starts in. */
const TERMINAL_PATHS: ReadonlyArray<{
  readonly path: string;
  readonly from: string;
  readonly status: string;
  readonly end: (db: TestDb, runId: string) => void;
}> = [
  { path: "worker completion (passed)", from: "running", status: "passed", end: (db, id) => complete(db, id, "passed") },
  { path: "worker completion (failed)", from: "running", status: "failed", end: (db, id) => complete(db, id, "failed") },
  { path: "dead-letter", from: "running", status: "failed", end: (db, id) => complete(db, id, "failed", "dead_letter") },
  { path: "rejection", from: "waiting-human-review", status: "rejected", end: (db, id) => reject(db, id) },
  {
    path: "cancel",
    from: "queued",
    status: "cancelled",
    end: (db, id) => Effect.runSync(requestRunCancel(db, { runId: id, actor: "alice", at: CLOSED_AT })),
  },
  {
    path: "termination",
    from: "running",
    status: "terminated",
    end: (db, id) => Effect.runSync(terminateRun(db, { runId: id, actor: "bob", reason: "stop", at: CLOSED_AT })),
  },
  { path: "timeout", from: "sleeping", status: "timed_out", end: (db, runId) => timeOut(db, runId) },
];

/** The parent's activity status for a child that ended in each run status. */
const SETTLED_AS: Readonly<Record<string, string>> = {
  passed: "completed",
  failed: "failed",
  rejected: "failed",
  cancelled: "cancelled",
  terminated: "cancelled",
  timed_out: "timed_out",
};

describe("child settlement", () => {
  // @spec INV-DUR-025
  it("settles the parent's child_workflow activity on every terminal path of the child, mapping its status", () => {
    for (const { path, from, status, end } of TERMINAL_PATHS) {
      const { raw, db } = openDb();
      seedParent(raw, { id: "run_p" });
      const child = childOf(spawn(db, spawnOf({ title: path })));
      expect([path, activityOf(raw, child.childRunId).status]).toEqual([path, "scheduled"]);
      putIn(raw, child.childRunId, from);
      // Old enough for the run timeout (the parent's 'then' sorts after every ISO time, so it never is).
      raw.prepare(`UPDATE factory_runs SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?`).run(child.childRunId);

      end(db, child.childRunId);

      expect([path, runState(raw, child.childRunId).status]).toEqual([path, status]);
      expect([path, activityOf(raw, child.childRunId)]).toMatchObject([
        path,
        { status: SETTLED_AS[status], completed_at: CLOSED_AT },
      ]);
      // The parent hears of it in its own history, once.
      const settledEvent = status === "passed" ? "child_workflow_completed" : "child_workflow_failed";
      expect([path, eventTypesOf(raw, "run_p")]).toEqual([path, [settledEvent]]);
      expect(runState(raw, "run_p").status).toBe("running");
    }
  });

  // @spec INV-DUR-025
  it("settles exactly once: a finished activity keeps its first outcome when the child is reset and ends again", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    const child = childOf(spawn(db, spawnOf()));
    putIn(raw, child.childRunId, "running");
    transitionRun(db, {
      runId: child.childRunId,
      from: ["running"],
      to: "passed",
      kind: "complete",
      actor: "worker:w1",
      at: CLOSED_AT,
      childResult: { outputJson: '{"artifactUri":"r2://out.mp4"}' },
    });
    const settled = activityOf(raw, child.childRunId);
    expect(settled).toEqual({
      status: "completed",
      completed_at: CLOSED_AT,
      // From when the child was asked for, its time in the queue and its waits included.
      duration_ms: Date.parse(CLOSED_AT) - Date.parse(AT),
      output_json: '{"artifactUri":"r2://out.mp4"}',
      failure_json: null,
    });

    // An operator resumes the finished child and it fails this time: the parent's activity is final.
    expect(
      transitionRun(db, {
        runId: child.childRunId,
        from: ["passed"],
        to: "queued",
        kind: "reset",
        actor: "operator",
        at: "2027-06-02T00:00:00.000Z",
      }).ok,
    ).toBe(true);
    putIn(raw, child.childRunId, "running");
    expect(complete(db, child.childRunId, "failed").ok).toBe(true);
    expect(activityOf(raw, child.childRunId)).toEqual(settled);
    expect(eventTypesOf(raw, "run_p")).toEqual(["child_workflow_completed"]);
  });

  // @spec INV-DUR-025
  it.effect("settles in the child's transaction: a settlement that fails rolls the child's transition back", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    const child = childOf(spawn(db, spawnOf()));
    raw.exec(`CREATE TRIGGER refuse_settlement BEFORE UPDATE ON run_activities
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);

    expect(yield* failureCode(requestRunCancel(db, { runId: child.childRunId, actor: "alice", at: CLOSED_AT }))).toBe("db_error");
    expect(runState(raw, child.childRunId).status).toBe("queued");
    expect(activityOf(raw, child.childRunId).status).toBe("scheduled");
    expect(eventTypesOf(raw, child.childRunId)).toEqual([]);
  }));
});

/**
 * A parent with one child per policy (spawned in this order, so closed in this order), a grandchild
 * below the terminated child and one below the abandoned child.
 */
const seedFamily = (raw: DatabaseSync, db: TestDb) => {
  seedParent(raw, { id: "run_p" });
  const child = (runId: string, overrides: Partial<ChildRunSpawn>): string =>
    childOf(spawn(db, spawnOf({ runId, title: runId, ...overrides }))).childRunId;
  const family = {
    terminate: child("run_c1", { parentClosePolicy: "terminate" }),
    cancelQueued: child("run_c2", { parentClosePolicy: "request_cancel" }),
    cancelRunning: child("run_c3", { parentClosePolicy: "request_cancel" }),
    abandon: child("run_c4", { parentClosePolicy: "abandon" }),
    finished: child("run_c5", { parentClosePolicy: "terminate" }),
    grandchild: child("run_g1", { parentRunId: "run_c1" }),
    abandonedGrandchild: child("run_g4", { parentRunId: "run_c4" }),
  };
  putIn(raw, family.cancelRunning, "running");
  putIn(raw, family.abandon, "running");
  putIn(raw, family.finished, "passed");
  return family;
};

const okResult = (result: RunTransitionResult) => {
  if (!result.ok) throw new Error(`expected the transition to commit, the run is ${result.currentStatus}`);
  return result;
};

describe("parent-close policy", () => {
  // @spec INV-DUR-026
  it("applies each open child's policy when the parent ends: terminate, request_cancel, abandon", () => {
    const { raw, db } = openDb();
    const family = seedFamily(raw, db);
    putIn(raw, "run_p", "running");

    const result = okResult(complete(db, "run_p", "passed"));

    expect(runState(raw, family.terminate)).toMatchObject({ status: "terminated", leased_by_worker: null });
    // The terminated child closes in turn: its own child follows the default policy.
    expect(runState(raw, family.grandchild).status).toBe("cancelled");
    expect(runState(raw, family.cancelQueued).status).toBe("cancelled");
    // A running child keeps its worker and gets one cancel request, as a direct cancel would.
    expect(runState(raw, family.cancelRunning)).toMatchObject({ status: "running", leased_by_worker: "w1" });
    expect(signalsOf(raw, family.cancelRunning)).toMatchObject([
      { signal_name: "__cancel", status: "delivered", note: "parent_closed" },
    ]);
    // An abandoned child, and everything below it, carries on.
    expect(runState(raw, family.abandon)).toMatchObject({ status: "running", leased_by_worker: "w1" });
    expect(signalsOf(raw, family.abandon)).toEqual([]);
    expect(runState(raw, family.abandonedGrandchild).status).toBe("queued");
    expect(runState(raw, family.finished).status).toBe("passed");

    // The closed children settled the parent's activities; the ones still running did not.
    expect(activityOf(raw, family.terminate).status).toBe("cancelled");
    expect(activityOf(raw, family.cancelQueued).status).toBe("cancelled");
    expect(activityOf(raw, family.cancelRunning).status).toBe("scheduled");
    expect(activityOf(raw, family.abandon).status).toBe("scheduled");

    expect(result.relatedEvents.map((event) => [event.runId, event.eventType])).toEqual([
      ["run_p", "child_workflow_failed"],
      [family.terminate, "run_terminated"],
      ["run_p", "child_workflow_failed"],
      [family.cancelQueued, "run_cancelled"],
      [family.cancelRunning, "run_cancel_requested"],
      // The terminated child closed its own activities, its wait on the grandchild included, so the
      // grandchild's ending finds nothing left to settle.
      [family.grandchild, "run_cancelled"],
    ]);
    expect(activityOf(raw, family.grandchild).status).toBe("cancelled");
    expect(result.event.payload).toMatchObject({
      terminatedRuns: 1,
      cancelledRuns: 2,
      cancelRequestedRuns: 1,
      abandonedRuns: 1,
    });
  });

  // @spec INV-DUR-008
  it("records the attempt of a running child that its parent's end terminates as terminated", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    const { childRunId: runId } = childOf(spawn(db, spawnOf({ parentClosePolicy: "terminate" })));
    putIn(raw, runId, "running");
    openAttempt(db, { runId, attempt: 1, workerId: "w1", stageId: "draft", at: AT });

    complete(db, "run_p", "passed");

    expect(runState(raw, runId).status).toBe("terminated");
    expect(endedAttempts(db, runId)).toMatchObject([{ outcome: "terminated" }]);
  });

  // @spec INV-DUR-026
  it("applies the policies whatever terminal status the parent reaches", () => {
    for (const { path, from, status, end } of TERMINAL_PATHS) {
      const { raw, db } = openDb();
      const family = seedFamily(raw, db);
      // Opened long before its children, so only the parent times out.
      raw.prepare(`UPDATE factory_runs SET created_at = '2026-01-01T00:00:00.000Z', updated_at = '2026-01-01T00:00:00.000Z' WHERE id = 'run_p'`).run();
      putIn(raw, "run_p", from);

      end(db, "run_p");

      expect([path, runState(raw, "run_p").status]).toEqual([path, status]);
      expect([path, runState(raw, family.terminate).status]).toEqual([path, "terminated"]);
      expect([path, runState(raw, family.grandchild).status]).toEqual([path, "cancelled"]);
      expect([path, runState(raw, family.cancelQueued).status]).toEqual([path, "cancelled"]);
      expect([path, signalsOf(raw, family.cancelRunning).map((signal) => signal.signal_name)]).toEqual([
        path,
        ["__cancel"],
      ]);
      expect([path, runState(raw, family.abandon).status]).toEqual([path, "running"]);
      expect([path, runState(raw, family.abandonedGrandchild).status]).toEqual([path, "queued"]);
    }
  });

  // @spec INV-DUR-026
  it("stores the configured default policy on a child spawned without one; a child from before the policy is request-cancelled", () => {
    const { raw, db } = openDb();
    seedParent(raw, { id: "run_p" });
    const byDefault = childOf(spawn(db, spawnOf({ title: "Default" }), 100, "terminate")).childRunId;
    const explicit = childOf(spawn(db, spawnOf({ title: "Explicit", parentClosePolicy: "abandon" }), 100, "terminate"))
      .childRunId;
    const legacy = childOf(spawn(db, spawnOf({ title: "Legacy" }))).childRunId;
    expect([policyOf(raw, byDefault), policyOf(raw, explicit)]).toEqual(["terminate", "abandon"]);
    raw.prepare(`UPDATE factory_runs SET parent_close_policy = NULL WHERE id = ?`).run(legacy);
    putIn(raw, "run_p", "running");

    complete(db, "run_p", "failed");

    expect(runState(raw, byDefault).status).toBe("terminated");
    expect(runState(raw, explicit).status).toBe("queued");
    expect(runState(raw, legacy).status).toBe("cancelled");
  });

  // @spec INV-DUR-026
  it("closes the children in the parent's transaction: a child that cannot close rolls the parent back", () => {
    const { raw, db } = openDb();
    const family = seedFamily(raw, db);
    putIn(raw, "run_p", "running");
    raw.exec(`CREATE TRIGGER refuse_close BEFORE UPDATE ON factory_runs WHEN OLD.id = '${family.terminate}'
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);

    expect(() => complete(db, "run_p", "passed")).toThrow();
    expect(runState(raw, "run_p").status).toBe("running");
    expect(runState(raw, family.cancelQueued).status).toBe("queued");
    expect(signalsOf(raw, family.cancelRunning)).toEqual([]);
    expect(eventTypesOf(raw, "run_p")).toEqual([]);
  });
});
