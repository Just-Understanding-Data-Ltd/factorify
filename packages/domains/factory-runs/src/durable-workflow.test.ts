import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import type { DatabaseSync } from "node:sqlite";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { makeDurableWorkflow } from "./durable-workflow";
import { finishEntry, startEntry } from "./run-entries";
import { registerSignalWaiter, takeBufferedSignal } from "./run-waits";
import { supersedePendingApprovals } from "./run-scope";
import {
  failureCode,
  holdAtReview,
  openDurableWorkflowDb as openDb,
  runState,
  seedRun,
  signalLimits,
  signalsOf,
} from "./testing";

const AnnotationRows = Schema.Array(
  Schema.Struct({
    verdict: Schema.String,
    reviewer: Schema.String,
    note: Schema.NullOr(Schema.String),
    tags_json: Schema.String,
    ai_passed: Schema.NullOr(Schema.Number),
  }),
);

const annotationsFor = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(AnnotationRows)(
    raw.prepare(`SELECT verdict, reviewer, note, tags_json, ai_passed FROM annotations WHERE run_id = ?`).all(runId),
  );

/** The step a reviewer may send the run back to. */
const writeScript = (db: ControlPlaneSqlite, runId: string): void => {
  const step = startEntry(db, { runId, name: "script", kind: "step", attempt: 1, workerId: "w1", at: "2026-12-21T00:00:00.000Z" });
  finishEntry(db, step, { outcome: { ok: true, value: "v1" }, at: "2026-12-21T00:00:00.000Z" });
};

describe("durable workflow signals", () => {
  // A resume supersedes the pending gate; its waiter must go with it, or a reviewer's plain
  // human_approval signal is spent on the dead waiter and the new gate never resolves.
  it.effect("a reviewer's signal after a resume answers the live gate, not the superseded gate's waiter", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    holdAtReview(db, { runId: "r1", gateId: "review" });
    supersedePendingApprovals(db, "r1", "2026-12-21T00:00:01Z");
    // Resumed and claimed again: only a running run enters a gate (INV-DUR-016).
    raw.prepare(`UPDATE factory_runs SET status = 'running' WHERE id = 'r1'`).run();
    holdAtReview(db, { runId: "r1", gateId: "review" });
    const sent = yield* workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "human_approval", payloadJson: '{"decision":"approved","reviewer":"ann"}' });
    expect(sent.resolvedApprovalId).not.toBeNull();
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", human_verdict: "good" });
  }));

  /** The entry a workflow starts when it waits for a signal. */
  const waitFor = (db: ControlPlaneSqlite, name: string) =>
    startEntry(db, { runId: "r1", name, kind: "signal", attempt: 1, workerId: "w1", at: "2026-12-21T00:00:00.000Z", wait: { kind: "signal", name } });

  it.effect("fulfils the waiter of a workflow, keeping its stage when the send names none", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    seedRun(raw, { id: "r1" });
    const workflow = makeDurableWorkflow(db);
    registerSignalWaiter(db, waitFor(db, "tweak"), "2026-12-21T00:00:00.000Z");
    const [waiter] = yield* workflow.listSignalsForRun("r1");
    expect(waiter).toMatchObject({ signal_name: "tweak", stage_id: "tweak", status: "waiting", sender: "workflow", payload_json: "{}" });
    expect(waiter?.deferred_token).toBe(`signal:r1:tweak:${waiter?.id}`);

    const sent = yield* workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: " tweak ", payloadJson: ' {"t":1} ' });
    expect(sent).toMatchObject({ matchedWaiter: true, resolvedApprovalId: null, nextRunStatus: null });
    expect(sent.signal).toMatchObject({
      id: waiter?.id,
      status: "consumed",
      payload_json: '{"t":1}',
      sender: "operator",
      note: null,
      stage_id: "tweak",
    });
    expect(yield* workflow.listSignalsForRun("r1")).toEqual([sent.signal]);
  }));

  it.effect("keeps a signal sent before anyone waits, and gives it to the first wait only", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    seedRun(raw, { id: "r1" });
    const workflow = makeDurableWorkflow(db);
    const sent = yield* workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "feedback", payloadJson: '{"x":2}', sender: " ops ", note: " hi " });
    expect(sent.matchedWaiter).toBe(false);
    expect(sent.signal).toMatchObject({ status: "delivered", sender: "ops", note: "hi", consumed_at: null });
    expect(sent.signal.delivered_at).toBe(sent.signal.created_at);

    const wait = waitFor(db, "feedback");
    expect(takeBufferedSignal(db, wait, "2026-12-21T00:00:01.000Z").taken).toBe(true);
    expect(yield* workflow.listSignalsForRun("r1")).toEqual([{ ...sent.signal, status: "consumed", consumed_at: "2026-12-21T00:00:01.000Z" }]);
    expect(takeBufferedSignal(db, wait, "2026-12-21T00:00:02.000Z").taken).toBe(false);
  }));

  it.effect("refuses a blank signal name and a payload that is not JSON, writing nothing", () => Effect.gen(function* () {
    const { db } = openDb();
    const workflow = makeDurableWorkflow(db);
    expect(yield* failureCode(workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "  " }))).toBe("bad_request");
    expect(yield* failureCode(workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "x", payloadJson: "{nope" }))).toBe(
      "bad_request",
    );
    expect(yield* workflow.listSignalsForRun("r1")).toEqual([]);
  }));

  // @spec INV-DUR-001
  it.effect("wakes a paused run only when asked and only from a held state", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "paused", status: "paused" });
    seedRun(raw, { id: "busy", status: "running" });
    expect((yield* workflow.sendSignal({ limits: signalLimits, runId: "paused", signalName: "go" })).nextRunStatus).toBeNull();
    expect(runState(raw, "paused").status).toBe("paused");
    expect((yield* workflow.sendSignal({ limits: signalLimits, runId: "paused", signalName: "go", wakeRun: true })).nextRunStatus).toBe(
      "queued",
    );
    expect(runState(raw, "paused")).toMatchObject({ status: "queued", leased_by_worker: null });
    expect((yield* workflow.sendSignal({ limits: signalLimits, runId: "busy", signalName: "go", wakeRun: true })).nextRunStatus).toBeNull();
    expect(runState(raw, "busy").status).toBe("running");
  }));

  // @spec INV-DUR-017
  it.effect("takes back the review of a run that it wakes: the run asks again when it gets there", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    holdAtReview(db, { runId: "r1", gateId: "final" });
    const sent = yield* workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "go", sender: "ann", wakeRun: true });
    expect(sent).toMatchObject({ nextRunStatus: "queued", events: [{ actor: "ann", payload: { kind: "wake", reason: "signal_received" } }] });
    expect(yield* workflow.listPendingApprovals()).toEqual([]);
    expect(signalsOf(raw, "r1")).toMatchObject([
      { signal_name: "human_approval:final", status: "timed_out" },
      { signal_name: "go", status: "delivered" },
    ]);
  }));
});

describe("durable workflow approval gates", () => {
  it.effect("suspends the run with a pending gate and an approval waiter, one pending gate per run and gate", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const entry = holdAtReview(db, { runId: "r1", gateId: "final" });
    expect(runState(raw, "r1")).toMatchObject({ status: "waiting-human-review", leased_by_worker: null });
    const [gate] = yield* workflow.listPendingApprovals();
    expect(gate).toMatchObject({ id: entry, mode: "needs_human_approve", deferred_token: `deferred:r1:final:${entry}` });
    const [waiter] = yield* workflow.listSignalsForRun("r1");
    expect(waiter).toMatchObject({
      signal_name: "human_approval:final",
      status: "waiting",
      approval_id: entry,
      stage_id: "final",
    });

    // The run is off its worker: it cannot be held a second time.
    expect(holdAtReview(db, { runId: "r1", gateId: "final" })).toBe("");
    expect(yield* workflow.listPendingApprovals()).toHaveLength(1);
    expect(yield* workflow.listPendingApprovals("r1")).toHaveLength(1);
    expect(yield* workflow.listPendingApprovals("r2")).toEqual([]);
  }));

  it.effect("lists the gates of one run when it is named, and of every run when not", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    const gates = ["r1", "r2"].map((id) => {
      seedRun(raw, { id });
      return holdAtReview(db, { runId: id, gateId: "final" });
    });
    const waiting = (runId?: string) => Effect.map(workflow.listPendingApprovals(runId), (rows) => rows.map((gate) => gate.id));
    expect(yield* waiting("r2")).toEqual([gates[1]]);
    expect(new Set(yield* waiting())).toEqual(new Set(gates));
  }));

  it.effect("resolves the gate a plain human_approval signal answers, scoring the AI against the rubric's pass mark", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    raw.exec(`INSERT INTO rubrics (id, pass_threshold) VALUES ('rb90', 90); INSERT INTO factories (id, default_rubric_id) VALUES ('f90', 'rb90')`);
    seedRun(raw, { id: "strict", factoryId: "f90", score: 88 });
    seedRun(raw, { id: "plain", score: 82 });
    const strict = holdAtReview(db, { runId: "strict", factoryId: "f90", gateId: "final" });
    holdAtReview(db, { runId: "plain", gateId: "final" });

    const sent = yield* workflow.sendSignal({
      limits: signalLimits,
      runId: "strict",
      signalName: "HUMAN_APPROVAL",
      payloadJson: JSON.stringify({ decision: "good", reviewer: "reviewer-1" }),
    });
    // Only the exact name "human_approval" answers any gate; other casings are ordinary signals.
    expect(sent.resolvedApprovalId).toBeNull();

    const approved = yield* workflow.sendSignal({
      limits: signalLimits,
      runId: "strict",
      signalName: "human_approval",
      payloadJson: JSON.stringify({ decision: "good", reviewer: "reviewer-1", note: "crisp" }),
    });
    expect(approved).toMatchObject({
      matchedWaiter: true,
      resolvedApprovalId: strict,
      nextRunStatus: "queued",
    });
    expect(approved.signal).toMatchObject({
      approval_id: approved.resolvedApprovalId,
      note: "Gate requires explicit human approval",
    });
    // The review is answered; the run goes back to its queue for what its workflow does next.
    expect(runState(raw, "strict")).toMatchObject({ status: "queued", human_verdict: "good" });
    expect(annotationsFor(raw, "strict")).toEqual([
      { verdict: "good", reviewer: "reviewer-1", note: "crisp", tags_json: "[]", ai_passed: 0 },
    ]);

    yield* workflow.sendSignal({ limits: signalLimits, runId: "plain", signalName: "human_approval", payloadJson: '{"decision":"reject"}', sender: "ops" });
    expect(runState(raw, "plain")).toMatchObject({ status: "rejected", human_verdict: "bad" });
    expect(annotationsFor(raw, "plain")).toEqual([
      { verdict: "bad", reviewer: "ops", note: null, tags_json: "[]", ai_passed: 0 },
    ]);
  }));

  it.effect("resolves a named gate from a buffered signal and rewinds the run to the requested stage", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    writeScript(db, "r1");
    holdAtReview(db, { runId: "r1", gateId: "first" });
    // Running again when it reaches the second gate: only a running run enters a gate (INV-DUR-016).
    raw.prepare(`UPDATE factory_runs SET status = 'running' WHERE id = 'r1'`).run();
    const second = holdAtReview(db, { runId: "r1", gateId: "second" });

    const sent = yield* workflow.sendSignal({
      limits: signalLimits,
      runId: "r1",
      signalName: "human_approval:second",
      payloadJson: JSON.stringify({ decision: "rewind", reviewer: "reviewer-1", rewindToStage: "script" }),
    });
    expect(sent).toMatchObject({
      matchedWaiter: true,
      resolvedApprovalId: second,
      nextRunStatus: "queued",
    });
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", current_stage: "script", human_verdict: "rewind" });
    // The run moved on: a workflow that still needs its other review asks for it again.
    expect(yield* workflow.listPendingApprovals()).toEqual([]);
    expect(annotationsFor(raw, "r1").map((a) => a.ai_passed)).toEqual([null]);
  }));

  // @spec INV-DUR-029
  it.effect("refuses an approval signal whose payload holds no decision", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    holdAtReview(db, { runId: "r1", gateId: "final" });
    const sent = workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "human_approval", payloadJson: '{"decision":"maybe"}' });
    expect(yield* failureCode(sent)).toBe("bad_request");
    expect(yield* workflow.listPendingApprovals()).toHaveLength(1);
    expect(annotationsFor(raw, "r1")).toEqual([]);
  }));

  it.effect("resolves a gate by id, delivers the decision to its waiter, and refuses a second answer", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1", score: 95 });
    const entry = holdAtReview(db, { runId: "r1", gateId: "final" });
    const approvalId = entry;
    const decision = { decision: "approved", reviewer: "reviewer-1", tags: ["tone"] } as const;

    expect(yield* workflow.resolveApprovalGate(approvalId, decision)).toEqual({
      approvalId,
      runId: "r1",
      nextStatus: "queued",
      events: [expect.objectContaining({ eventType: "run_transitioned", runId: "r1", actor: "reviewer-1" })],
    });
    const [waiter] = yield* workflow.listSignalsForRun("r1");
    expect(waiter).toMatchObject({
      status: "delivered",
      sender: "reviewer-1",
      note: "Gate requires explicit human approval",
      payload_json: JSON.stringify({ decision: "approved", reviewer: "reviewer-1" }),
    });
    expect(annotationsFor(raw, "r1")).toEqual([
      { verdict: "good", reviewer: "reviewer-1", note: null, tags_json: '["tone"]', ai_passed: 1 },
    ]);
    expect(yield* failureCode(workflow.resolveApprovalGate(approvalId, decision))).toBe("conflict");
    expect(yield* failureCode(workflow.resolveApprovalGate("apr_missing", decision))).toBe("not_found");
    expect(annotationsFor(raw, "r1")).toHaveLength(1);

    seedRun(raw, { id: "r2" });
    writeScript(db, "r2");
    const noted = holdAtReview(db, { runId: "r2", gateId: "final" });
    yield* workflow.resolveApprovalGate(noted, {
      decision: "rewind",
      reviewer: "reviewer-1",
      note: "redo the hook",
      rewindToStage: "script",
    });
    const [rewound] = yield* workflow.listSignalsForRun("r2");
    expect(rewound).toMatchObject({
      note: "redo the hook",
      payload_json: JSON.stringify({ decision: "rewind", reviewer: "reviewer-1", note: "redo the hook", rewindToStage: "script" }),
    });
    expect(runState(raw, "r2")).toMatchObject({ status: "queued", current_stage: "script" });
  }));

  it.effect("refuses to resolve a gate a resume superseded", () => Effect.gen(function* () {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const entry = holdAtReview(db, { runId: "r1", gateId: "final" });
    supersedePendingApprovals(db, "r1", "2026-12-21T00:00:00Z");
    expect(yield* workflow.listPendingApprovals()).toEqual([]);
    const code = yield* failureCode(
      workflow.resolveApprovalGate(entry, {
        decision: "approved",
        reviewer: "reviewer-1",
      }),
    );
    expect(code).toBe("conflict");
    expect(runState(raw, "r1").status).toBe("waiting-human-review");
  }));
});
