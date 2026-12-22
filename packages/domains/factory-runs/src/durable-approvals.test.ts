import type { DatabaseSync } from "node:sqlite";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { GateVerdict } from "./approval-gates";
import { makeDurableWorkflow, type DurableWorkflow } from "./durable-workflow";
import { RUN_STATUSES } from "./run-state-machine";
import { workflowJournal } from "./schema";
import { codeOf, createWorkflowJournalFactory, openDurableWorkflowDb, runState, seedRun, signalLimits } from "./testing";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const failureCode = <A, E extends { readonly code: string }>(effect: Effect.Effect<A, E>) => run(codeOf(effect));

const HUMAN: GateVerdict = { action: "needs_human_approve", reason: "Gate requires explicit human approval" };
const AUTO: GateVerdict = { action: "auto_approved", reason: "score ok" };

const enter = (workflow: DurableWorkflow, runId: string, gateId: string, verdict: GateVerdict = HUMAN) =>
  workflow.enterApprovalGate({ runId, factoryId: "f1", gateId, verdict });

/** Suspend a running run at a human gate, returning the gate's approval id. */
const suspend = async (workflow: DurableWorkflow, runId: string, gateId: string): Promise<string> => {
  const entry = await run(enter(workflow, runId, gateId));
  if (entry.status !== "suspended") throw new Error("expected a suspended gate");
  return entry.approvalId;
};

const count = (raw: DatabaseSync, sql: string, ...params: Array<string>): number =>
  Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Number }))(raw.prepare(sql).get(...params)).n;

const GateRows = Schema.Array(Schema.Struct({ gate_id: Schema.String, status: Schema.String }));
const gatesOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(GateRows)(
    raw.prepare(`SELECT gate_id, status FROM approval_gates WHERE run_id = ? ORDER BY rowid`).all(runId),
  );

const SignalRows = Schema.Array(Schema.Struct({ signal_name: Schema.String, status: Schema.String }));
const signalsOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(SignalRows)(
    raw.prepare(`SELECT signal_name, status FROM workflow_signals WHERE run_id = ? ORDER BY rowid`).all(runId),
  );

const annotationCount = (raw: DatabaseSync, runId: string) =>
  count(raw, `SELECT COUNT(*) AS n FROM annotations WHERE run_id = ?`, runId);

describe("entering an approval gate", () => {
  // @spec INV-DUR-016
  it("accepts only a running run, refusing every other status with conflict and creating no gate or waiter", async () => {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    for (const status of RUN_STATUSES.filter((candidate) => candidate !== "running")) {
      seedRun(raw, { id: `run_${status}`, status });
      for (const verdict of [HUMAN, AUTO]) {
        expect(await failureCode(enter(workflow, `run_${status}`, "final", verdict)), `${status} ${verdict.action}`).toBe(
          "conflict",
        );
      }
      expect(runState(raw, `run_${status}`).status).toBe(status);
    }
    expect(await failureCode(enter(workflow, "run_missing", "final"))).toBe("not_found");
    expect(count(raw, `SELECT COUNT(*) AS n FROM approval_gates`)).toBe(0);
    expect(count(raw, `SELECT COUNT(*) AS n FROM workflow_signals`)).toBe(0);
    expect(count(raw, `SELECT COUNT(*) AS n FROM factory_events`)).toBe(0);

    seedRun(raw, { id: "held" });
    expect(await failureCode(enter(workflow, "held", "final"))).toBe("succeeded");
    expect(runState(raw, "held").status).toBe("waiting-human-review");
    seedRun(raw, { id: "auto" });
    expect(await failureCode(enter(workflow, "auto", "final", AUTO))).toBe("succeeded");
    expect(runState(raw, "auto").status).toBe("passed");
  });
});

describe("deciding a gate whose run moved on", () => {
  // @spec INV-DUR-017
  it("marks the gate superseded and refuses the decision, leaving the run and annotations unchanged", async () => {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const first = await suspend(workflow, "r1", "first");
    // The run moves on without the first gate being decided (a worker re-queued it, say).
    raw.prepare(`UPDATE factory_runs SET status = 'queued' WHERE id = 'r1'`).run();

    const decision = { decision: "approved", reviewer: "ann" } as const;
    expect(await failureCode(workflow.resolveApprovalGate(first, decision))).toBe("conflict");
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", human_verdict: null });
    expect(annotationCount(raw, "r1")).toBe(0);
    expect(gatesOf(raw, "r1")).toEqual([{ gate_id: "first", status: "superseded" }]);
    expect(signalsOf(raw, "r1")).toEqual([{ signal_name: "human_approval:first", status: "timed_out" }]);
    // Superseded is final: asking again is still a conflict and still changes nothing.
    expect(await failureCode(workflow.resolveApprovalGate(first, decision))).toBe("conflict");
    expect(runState(raw, "r1").status).toBe("queued");
  });

  // @spec INV-DUR-017
  it("refuses a reviewer's signal for a gate whose run moved on, storing no signal and superseding the gate", async () => {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    await suspend(workflow, "r1", "first");
    raw.prepare(`UPDATE factory_runs SET status = 'queued' WHERE id = 'r1'`).run();

    const sent = workflow.sendSignal({
      runId: "r1",
      signalName: "human_approval:first",
      payloadJson: JSON.stringify({ decision: "rejected", reviewer: "ann" }),
      limits: signalLimits,
    });
    expect(await failureCode(sent)).toBe("conflict");
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", human_verdict: null });
    expect(annotationCount(raw, "r1")).toBe(0);
    expect(gatesOf(raw, "r1")).toEqual([{ gate_id: "first", status: "superseded" }]);
    expect(signalsOf(raw, "r1")).toEqual([{ signal_name: "human_approval:first", status: "timed_out" }]);
  });

  // @spec INV-DUR-017
  it("refuses the second gate of a run an earlier decision already moved on", async () => {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const first = await suspend(workflow, "r1", "first");
    // A second gate of the same pass: a worker re-entered review before the first was decided.
    raw.prepare(`UPDATE factory_runs SET status = 'running' WHERE id = 'r1'`).run();
    const second = await suspend(workflow, "r1", "second");

    await run(workflow.resolveApprovalGate(second, { decision: "rewind", reviewer: "ann" }));
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", human_verdict: "rewind" });
    expect(await failureCode(workflow.resolveApprovalGate(first, { decision: "approved", reviewer: "bob" }))).toBe(
      "conflict",
    );
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", human_verdict: "rewind" });
    expect(annotationCount(raw, "r1")).toBe(1);
    expect(gatesOf(raw, "r1")).toEqual([
      { gate_id: "first", status: "superseded" },
      { gate_id: "second", status: "resolved" },
    ]);
  });
});

const PINNED = JSON.stringify({ stageIds: ["research", "draft", "eval", "review", "publish"] });

/** A completed journal result for each stage, as the run's first pass left them. */
const journalEveryStage = (db: Parameters<typeof makeDurableWorkflow>[0], runId: string) => {
  for (const stage of ["research", "draft", "eval", "publish"]) {
    db.insert(workflowJournal)
      .values(
        createWorkflowJournalFactory({
          run_id: runId,
          activity_name: stage,
          idempotency_key: `${runId}:${stage}`,
          status: "completed",
          result_json: "{}",
        }),
      )
      .run();
  }
};

const JournalRows = Schema.Array(Schema.Struct({ activity_name: Schema.String, status: Schema.String }));
const journalOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(JournalRows)(
    raw.prepare(`SELECT activity_name, status FROM workflow_journal WHERE run_id = ? ORDER BY rowid`).all(runId),
  );

describe("rewinding a run", () => {
  // @spec INV-DUR-018
  it("refuses a rewindToStage outside the run's pinned stage list with bad_request, changing nothing", async () => {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    raw.prepare(`UPDATE factory_runs SET manifest_json = ? WHERE id = 'r1'`).run(PINNED);
    journalEveryStage(db, "r1");
    const gate = await suspend(workflow, "r1", "review");
    const before = { run: runState(raw, "r1"), journal: journalOf(raw, "r1"), signals: signalsOf(raw, "r1") };

    const rewind = { decision: "rewind", reviewer: "ann", rewindToStage: "polish" } as const;
    expect(await failureCode(workflow.resolveApprovalGate(gate, rewind))).toBe("bad_request");
    const viaSignal = workflow.sendSignal({
      runId: "r1",
      signalName: "human_approval:review",
      payloadJson: JSON.stringify(rewind),
      limits: signalLimits,
    });
    expect(await failureCode(viaSignal)).toBe("bad_request");

    expect({ run: runState(raw, "r1"), journal: journalOf(raw, "r1"), signals: signalsOf(raw, "r1") }).toEqual(before);
    expect(gatesOf(raw, "r1")).toEqual([{ gate_id: "review", status: "pending" }]);
    expect(annotationCount(raw, "r1")).toBe(0);
  });

  // @spec INV-DUR-018
  it("invalidates the journal results of the target stage and every later stage in the decision's transaction", async () => {
    for (const via of ["route", "signal"] as const) {
      const { raw, db } = openDurableWorkflowDb();
      const workflow = makeDurableWorkflow(db);
      seedRun(raw, { id: "r1" });
      raw.prepare(`UPDATE factory_runs SET manifest_json = ? WHERE id = 'r1'`).run(PINNED);
      journalEveryStage(db, "r1");
      const gate = await suspend(workflow, "r1", "review");
      // The factory's live definition no longer has "eval": the run's pinned list still governs.
      raw.prepare(`INSERT INTO factories (id, version, stages_json) VALUES ('f1', '2', ?)`).run('[{"id":"draft"},{"id":"publish"}]');

      const rewind = { decision: "rewind", reviewer: "ann", rewindToStage: "eval" } as const;
      if (via === "route") {
        await run(workflow.resolveApprovalGate(gate, rewind));
      } else {
        await run(
          workflow.sendSignal({
            runId: "r1",
            signalName: "human_approval:review",
            payloadJson: JSON.stringify(rewind),
            limits: signalLimits,
          }),
        );
      }

      expect(runState(raw, "r1"), via).toMatchObject({ status: "queued", current_stage: "eval", human_verdict: "rewind" });
      expect(journalOf(raw, "r1"), via).toEqual([
        { activity_name: "research", status: "completed" },
        { activity_name: "draft", status: "completed" },
        { activity_name: "eval", status: "invalidated" },
        { activity_name: "publish", status: "invalidated" },
      ]);
      // The freed keys let the rewound stages run again.
      const replay = await run(
        workflow.runDurableActivity({
          runId: "r1",
          activityName: "eval",
          idempotencyKey: "r1:eval",
          result: Schema.Struct({ score: Schema.Number }),
          execute: Effect.succeed({ score: 91 }),
        }),
      );
      expect(replay, via).toEqual({ value: { score: 91 }, replayed: false });
      const [event] = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ payload_json: Schema.String })))(
        raw
          .prepare(`SELECT payload_json FROM factory_events WHERE run_id = 'r1' ORDER BY rowid DESC LIMIT 1`)
          .all(),
      );
      expect(Schema.decodeSync(Schema.fromJsonString(Schema.Json))(event?.payload_json ?? "{}"), via).toMatchObject({
        fromStatus: "waiting-human-review",
        toStatus: "queued",
        invalidatedJournalKeys: JSON.stringify(["r1:eval", "r1:publish"]),
      });
    }
  });
});
