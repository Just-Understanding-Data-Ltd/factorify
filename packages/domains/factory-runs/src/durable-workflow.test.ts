import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { makeDurableWorkflow, recordStageOverride, type DurableWorkflow } from "./durable-workflow";
import { workflowJournal } from "./schema.control-plane";
import { forgetStageResults, supersedePendingApprovals } from "./stale-run-work";
import {
  codeOf,
  createWorkflowJournalFactory,
  openDurableWorkflowDb as openDb,
  runState,
  seededHolder,
  seedRun,
  signalLimits,
} from "./testing";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const failureCode = <A, E extends { readonly code: string }>(effect: Effect.Effect<A, E>) => run(codeOf(effect));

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

const humanGate = (workflow: DurableWorkflow, runId: string, gateId: string) =>
  workflow.enterApprovalGate({
    runId,
    factoryId: "f1",
    gateId,
    verdict: { action: "needs_human_approve", reason: "Gate requires explicit human approval" },
  });

const suspend = (workflow: DurableWorkflow, runId: string, gateId: string) => run(humanGate(workflow, runId, gateId));

describe("durable workflow signals", () => {
  // A resume supersedes the pending gate; its waiter must go with it, or a reviewer's plain
  // human_approval signal is spent on the dead waiter and the new gate never resolves.
  it("a reviewer's signal after a resume answers the live gate, not the superseded gate's waiter", async () => {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    await suspend(workflow, "r1", "review");
    supersedePendingApprovals(db, "r1", "2026-12-21T00:00:01Z");
    // Resumed and claimed again: only a running run enters a gate (INV-DUR-016).
    raw.prepare(`UPDATE factory_runs SET status = 'running' WHERE id = 'r1'`).run();
    await suspend(workflow, "r1", "review");
    const sent = await run(
      workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "human_approval", payloadJson: '{"decision":"approved","reviewer":"ann"}' }),
    );
    expect(sent.resolvedApprovalId).not.toBeNull();
    expect(runState(raw, "r1").status).toBe("passed");
  });

  it("fulfils an earlier waiter, keeping its note and stage when the send names none", async () => {
    const { raw, db } = openDb();
    seedRun(raw, { id: "r1" });
    const workflow = makeDurableWorkflow(db);
    const waiter = await run(workflow.awaitSignal({ runId: "r1", signalName: " tweak ", stageId: "build", awaiter: seededHolder }));
    expect(waiter.status).toBe("waiting");
    expect(waiter.signal).toMatchObject({ signal_name: "tweak", stage_id: "build", sender: "workflow", payload_json: "{}" });
    expect(waiter.signal.deferred_token).toBe(`signal:r1:tweak:${waiter.signal.id}`);

    const again = await run(workflow.awaitSignal({ runId: "r1", signalName: "tweak", awaiter: seededHolder }));
    expect(again.signal.id).toBe(waiter.signal.id);

    const sent = await run(workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "tweak", payloadJson: ' {"t":1} ' }));
    expect(sent).toMatchObject({ matchedWaiter: true, resolvedApprovalId: null, nextRunStatus: null });
    expect(sent.signal).toMatchObject({
      id: waiter.signal.id,
      status: "delivered",
      payload_json: '{"t":1}',
      sender: "operator",
      note: null,
      stage_id: "build",
    });
    const [stored] = await run(workflow.listSignalsForRun("r1"));
    expect(stored).toEqual(sent.signal);
  });

  it("buffers a signal sent before anyone waits and hands it to the next await once", async () => {
    const { raw, db } = openDb();
    seedRun(raw, { id: "r1" });
    const workflow = makeDurableWorkflow(db);
    const sent = await run(
      workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "feedback", payloadJson: '{"x":2}', sender: " ops ", note: " hi " }),
    );
    expect(sent.matchedWaiter).toBe(false);
    expect(sent.signal).toMatchObject({ status: "delivered", sender: "ops", note: "hi", consumed_at: null });
    expect(sent.signal.delivered_at).toBe(sent.signal.created_at);

    const consumed = await run(workflow.awaitSignal({ runId: "r1", signalName: "feedback", awaiter: seededHolder }));
    expect(consumed.status).toBe("resolved");
    expect(consumed.signal).toMatchObject({ id: sent.signal.id, status: "consumed", payload_json: '{"x":2}' });
    const [stored] = await run(workflow.listSignalsForRun("r1"));
    expect(stored).toEqual(consumed.signal);

    const next = await run(workflow.awaitSignal({ runId: "r1", signalName: "feedback", awaiter: seededHolder }));
    expect(next.status).toBe("waiting");
    expect(next.signal.id).not.toBe(sent.signal.id);
  });

  it("refuses a blank signal name and a payload that is not JSON, writing nothing", async () => {
    const { db } = openDb();
    const workflow = makeDurableWorkflow(db);
    expect(await failureCode(workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "  " }))).toBe("bad_request");
    expect(await failureCode(workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "x", payloadJson: "{nope" }))).toBe(
      "bad_request",
    );
    expect(await run(workflow.listSignalsForRun("r1"))).toEqual([]);
  });

  it("wakes a paused run only when asked and only from a held state", async () => {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "paused", status: "paused" });
    seedRun(raw, { id: "busy", status: "running" });
    expect((await run(workflow.sendSignal({ limits: signalLimits, runId: "paused", signalName: "go" }))).nextRunStatus).toBeNull();
    expect(runState(raw, "paused").status).toBe("paused");
    expect((await run(workflow.sendSignal({ limits: signalLimits, runId: "paused", signalName: "go", wakeRun: true }))).nextRunStatus).toBe(
      "queued",
    );
    expect(runState(raw, "paused")).toMatchObject({ status: "queued", leased_by_worker: null });
    expect((await run(workflow.sendSignal({ limits: signalLimits, runId: "busy", signalName: "go", wakeRun: true }))).nextRunStatus).toBeNull();
    expect(runState(raw, "busy").status).toBe("running");
  });
});

describe("durable workflow approval gates", () => {
  it("auto-approves without a waiter and passes the run", async () => {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const entry = await run(
      workflow.enterApprovalGate({
        runId: "r1",
        factoryId: "f1",
        gateId: "final",
        verdict: { action: "auto_approved", reason: "score ok" },
      }),
    );
    expect(entry).toEqual({ status: "approved", modeApplied: "auto_approve", reason: "score ok" });
    expect(runState(raw, "r1").status).toBe("passed");
    expect(await run(workflow.listPendingApprovals())).toEqual([]);
    expect(await run(workflow.listSignalsForRun("r1"))).toEqual([]);
  });

  it("suspends the run with a pending gate and an approval waiter, one pending gate per run and gate", async () => {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const entry = await suspend(workflow, "r1", "final");
    if (entry.status !== "suspended") throw new Error("expected a suspended gate");
    expect(runState(raw, "r1")).toMatchObject({ status: "waiting-human-review", leased_by_worker: null });
    const [gate] = await run(workflow.listPendingApprovals());
    expect(gate).toMatchObject({ id: entry.approvalId, mode: "needs_human_approve", deferred_token: entry.deferredToken });
    const [waiter] = await run(workflow.listSignalsForRun("r1"));
    expect(waiter).toMatchObject({
      signal_name: "human_approval:final",
      status: "waiting",
      approval_id: entry.approvalId,
      stage_id: "final",
    });

    expect(await failureCode(humanGate(workflow, "r1", "final"))).toBe("conflict");
  });

  it("resolves the gate a plain human_approval signal answers, scoring the AI against the rubric's pass mark", async () => {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    raw.exec(`INSERT INTO rubrics (id, pass_threshold) VALUES ('rb90', 90); INSERT INTO factories (id, default_rubric_id) VALUES ('f90', 'rb90')`);
    seedRun(raw, { id: "strict", factoryId: "f90", score: 88 });
    seedRun(raw, { id: "plain", score: 82 });
    const strict = await suspend(workflow, "strict", "final");
    await suspend(workflow, "plain", "final");

    const sent = await run(
      workflow.sendSignal({
        limits: signalLimits,
        runId: "strict",
        signalName: "HUMAN_APPROVAL",
        payloadJson: JSON.stringify({ decision: "good", reviewer: "reviewer-1" }),
      }),
    );
    // Only the exact name "human_approval" answers any gate; other casings are ordinary signals.
    expect(sent.resolvedApprovalId).toBeNull();

    const approved = await run(
      workflow.sendSignal({
        limits: signalLimits,
        runId: "strict",
        signalName: "human_approval",
        payloadJson: JSON.stringify({ decision: "good", reviewer: "reviewer-1", note: "crisp" }),
      }),
    );
    expect(approved).toMatchObject({
      matchedWaiter: true,
      resolvedApprovalId: strict.status === "suspended" ? strict.approvalId : "",
      nextRunStatus: "passed",
    });
    expect(approved.signal).toMatchObject({
      approval_id: approved.resolvedApprovalId,
      note: "Gate requires explicit human approval",
    });
    expect(runState(raw, "strict")).toMatchObject({ status: "passed", human_verdict: "good" });
    expect(annotationsFor(raw, "strict")).toEqual([
      { verdict: "good", reviewer: "reviewer-1", note: "crisp", tags_json: "[]", ai_passed: 0 },
    ]);

    await run(
      workflow.sendSignal({ limits: signalLimits, runId: "plain", signalName: "human_approval", payloadJson: '{"decision":"reject"}', sender: "ops" }),
    );
    expect(runState(raw, "plain")).toMatchObject({ status: "rejected", human_verdict: "bad" });
    expect(annotationsFor(raw, "plain")).toEqual([
      { verdict: "bad", reviewer: "ops", note: null, tags_json: "[]", ai_passed: 0 },
    ]);
  });

  it("resolves a named gate from a buffered signal and rewinds the run to the requested stage", async () => {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    await suspend(workflow, "r1", "first");
    // Running again when it reaches the second gate: only a running run enters a gate (INV-DUR-016).
    raw.prepare(`UPDATE factory_runs SET status = 'running' WHERE id = 'r1'`).run();
    const second = await suspend(workflow, "r1", "second");

    const sent = await run(
      workflow.sendSignal({
        limits: signalLimits,
        runId: "r1",
        signalName: "human_approval:second",
        payloadJson: JSON.stringify({ decision: "rewind", reviewer: "reviewer-1", rewindToStage: "script" }),
      }),
    );
    expect(sent).toMatchObject({
      matchedWaiter: true,
      resolvedApprovalId: second.status === "suspended" ? second.approvalId : "",
      nextRunStatus: "queued",
    });
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", current_stage: "script", human_verdict: "rewind" });
    expect((await run(workflow.listPendingApprovals())).map((gate) => gate.gate_id)).toEqual(["first"]);
    expect(annotationsFor(raw, "r1").map((a) => a.ai_passed)).toEqual([null]);
  });

  it("ignores an approval signal whose payload holds no decision", async () => {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    await suspend(workflow, "r1", "final");
    const sent = await run(workflow.sendSignal({ limits: signalLimits, runId: "r1", signalName: "human_approval", payloadJson: '{"decision":"maybe"}' }));
    expect(sent).toMatchObject({ matchedWaiter: true, resolvedApprovalId: null, nextRunStatus: null });
    expect(await run(workflow.listPendingApprovals())).toHaveLength(1);
    expect(annotationsFor(raw, "r1")).toEqual([]);
  });

  it("resolves a gate by id, delivers the decision to its waiter, and refuses a second answer", async () => {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1", score: 95 });
    const entry = await suspend(workflow, "r1", "final");
    const approvalId = entry.status === "suspended" ? entry.approvalId : "";
    const decision = { decision: "approved", reviewer: "reviewer-1", tags: ["tone"], criterionOverridesJson: '{"c":1}' } as const;

    expect(await run(workflow.resolveApprovalGate(approvalId, decision))).toEqual({
      approvalId,
      runId: "r1",
      nextStatus: "passed",
      events: [expect.objectContaining({ eventType: "run_passed", runId: "r1", actor: "reviewer-1" })],
    });
    const [waiter] = await run(workflow.listSignalsForRun("r1"));
    expect(waiter).toMatchObject({
      status: "delivered",
      sender: "reviewer-1",
      note: "Gate requires explicit human approval",
      payload_json: JSON.stringify({ decision: "approved", reviewer: "reviewer-1" }),
    });
    expect(annotationsFor(raw, "r1")).toEqual([
      { verdict: "good", reviewer: "reviewer-1", note: null, tags_json: '["tone"]', ai_passed: 1 },
    ]);
    expect(await failureCode(workflow.resolveApprovalGate(approvalId, decision))).toBe("conflict");
    expect(await failureCode(workflow.resolveApprovalGate("apr_missing", decision))).toBe("not_found");
    expect(annotationsFor(raw, "r1")).toHaveLength(1);

    seedRun(raw, { id: "r2" });
    const noted = await suspend(workflow, "r2", "final");
    await run(
      workflow.resolveApprovalGate(noted.status === "suspended" ? noted.approvalId : "", {
        decision: "rewind",
        reviewer: "reviewer-1",
        note: "redo the hook",
        rewindToStage: "script",
      }),
    );
    const [rewound] = await run(workflow.listSignalsForRun("r2"));
    expect(rewound).toMatchObject({
      note: "redo the hook",
      payload_json: JSON.stringify({ decision: "rewind", reviewer: "reviewer-1", note: "redo the hook", rewindToStage: "script" }),
    });
    expect(runState(raw, "r2")).toMatchObject({ status: "queued", current_stage: "script" });
  });

  it("refuses to resolve a gate a resume superseded", async () => {
    const { raw, db } = openDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const entry = await suspend(workflow, "r1", "final");
    supersedePendingApprovals(db, "r1", "2026-12-21T00:00:00Z");
    expect(await run(workflow.listPendingApprovals())).toEqual([]);
    const code = await failureCode(
      workflow.resolveApprovalGate(entry.status === "suspended" ? entry.approvalId : "", {
        decision: "approved",
        reviewer: "reviewer-1",
      }),
    );
    expect(code).toBe("conflict");
    expect(runState(raw, "r1").status).toBe("waiting-human-review");
  });
});

describe("durable workflow journal", () => {
  it("runs an activity once per idempotency key and replays its decoded result", async () => {
    const { db } = openDb();
    const workflow = makeDurableWorkflow(db);
    let executions = 0;
    const activity = (cost: number) =>
      workflow.runDurableActivity({
        runId: "r1",
        activityName: "tts",
        idempotencyKey: "r1:tts",
        result: Schema.Struct({ cost: Schema.Number }),
        execute: Effect.sync(() => {
          executions += 1;
          return { cost };
        }),
      });
    expect(await run(activity(1500))).toEqual({ value: { cost: 1500 }, replayed: false });
    expect(await run(activity(9999))).toEqual({ value: { cost: 1500 }, replayed: true });
    expect(executions).toBe(1);
    const [entry] = await run(workflow.listJournalForRun("r1"));
    expect(entry).toMatchObject({ activity_name: "tts", status: "completed", result_json: '{"cost":1500}' });
  });

  it("reports a journalled result that does not match the activity's schema instead of replaying it", async () => {
    const { db } = openDb();
    const workflow = makeDurableWorkflow(db);
    db.insert(workflowJournal)
      .values(createWorkflowJournalFactory({ idempotency_key: "k", status: "completed", result_json: '{"cost":"free"}' }))
      .run();
    const code = await failureCode(
      workflow.runDurableActivity({
        runId: "r1",
        activityName: "tts",
        idempotencyKey: "k",
        result: Schema.Struct({ cost: Schema.Number }),
        execute: Effect.succeed({ cost: 1 }),
      }),
    );
    expect(code).toBe("db_error");
  });

  it("keeps one override per run and stage, and forgets only the named stages' results", async () => {
    const { db } = openDb();
    const workflow = makeDurableWorkflow(db);
    for (const stage of ["script", "render", "publish"]) {
      db.insert(workflowJournal)
        .values(createWorkflowJournalFactory({ run_id: "r1", activity_name: stage, status: "completed", created_at: `t-${stage}` }))
        .run();
    }
    forgetStageResults(db, "r1", ["render", "publish"], "t0");
    const live = (await run(workflow.listJournalForRun("r1"))).filter((entry) => entry.status !== "invalidated");
    expect(live.map((entry) => entry.activity_name)).toEqual(["script"]);

    recordStageOverride(db, { runId: "r1", stageId: "render", inputJson: '{"v":1}' }, "t1");
    recordStageOverride(db, { runId: "r1", stageId: "render", inputJson: '{"v":2}' }, "t2");
    const overrides = (await run(workflow.listJournalForRun("r1"))).filter((entry) => entry.status === "override-input");
    expect(overrides).toHaveLength(1);
    expect(overrides[0]).toMatchObject({
      idempotency_key: "r1:render:override",
      result_json: '{"v":2}',
      created_at: "t1",
      updated_at: "t2",
    });
  });
});
