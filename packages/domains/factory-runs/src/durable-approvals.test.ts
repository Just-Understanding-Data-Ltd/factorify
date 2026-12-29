import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { makeAnnotations } from "@domains/annotations";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { holdRunForReview } from "./control-plane-runs";
import { makeDurableWorkflow } from "./durable-workflow";
import { recordArtifact } from "./run-artifacts";
import { entryOutcome, findEntry, finishEntry, startEntry } from "./run-entries";
import { lastSentBack, recordDecidedGate } from "./run-progress";
import type { ApprovalDecision } from "./run-requests";
import { RUN_STATUSES } from "./run-status";
import { failureCode, holdAtReview, openDurableWorkflowDb, runState, seedRun, signalLimits, signalsOf } from "./testing";

const AT = "2026-12-21T00:00:00.000Z";

const count = (raw: DatabaseSync, sql: string, ...params: Array<string>): number =>
  Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Number }))(raw.prepare(sql).get(...params)).n;

const GateRows = Schema.Array(Schema.Struct({ gate_id: Schema.String, status: Schema.String }));
const gatesOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(GateRows)(
    raw.prepare(`SELECT gate_id, status FROM approval_gates WHERE run_id = ? ORDER BY rowid`).all(runId),
  );

const annotationCount = (raw: DatabaseSync, runId: string) =>
  count(raw, `SELECT COUNT(*) AS n FROM annotations WHERE run_id = ?`, runId);

describe("entering an approval gate", () => {
  // @spec INV-DUR-016
  it("accepts only a running run, leaving every other status as it is and creating no gate or waiter", async () => {
    const { raw, db } = openDurableWorkflowDb();
    for (const status of RUN_STATUSES.filter((candidate) => candidate !== "running")) {
      seedRun(raw, { id: `run_${status}`, status });
      expect(holdRunForReview(db, `run_${status}`, "final", AT)).toEqual({ ok: false, currentStatus: status });
      expect(runState(raw, `run_${status}`)).toMatchObject({ status, current_stage: "render" });
    }
    expect(holdRunForReview(db, "run_missing", "final", AT)).toEqual({ ok: false, currentStatus: null });
    expect(count(raw, `SELECT COUNT(*) AS n FROM approval_gates`)).toBe(0);
    expect(count(raw, `SELECT COUNT(*) AS n FROM workflow_signals`)).toBe(0);
    expect(count(raw, `SELECT COUNT(*) AS n FROM factory_events`)).toBe(0);

    seedRun(raw, { id: "held" });
    holdAtReview(db, { runId: "held", gateId: "final" });
    expect(runState(raw, "held")).toMatchObject({ status: "waiting-human-review", leased_by_worker: null });
    expect(gatesOf(raw, "held")).toEqual([{ gate_id: "final", status: "pending" }]);
  });
});

describe("deciding a gate whose run moved on", () => {
  // @spec INV-DUR-017
  it.effect("marks the gate superseded and refuses the decision, leaving the run and annotations unchanged", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const first = holdAtReview(db, { runId: "r1", gateId: "first" });
    // The run moves on without the first gate being decided (a worker re-queued it, say).
    raw.prepare(`UPDATE factory_runs SET status = 'queued' WHERE id = 'r1'`).run();

    const decision = { decision: "approved", reviewer: "ann" } as const;
    expect(yield* failureCode(workflow.resolveApprovalGate(first, decision))).toBe("conflict");
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", human_verdict: null });
    expect(annotationCount(raw, "r1")).toBe(0);
    expect(gatesOf(raw, "r1")).toEqual([{ gate_id: "first", status: "superseded" }]);
    expect(signalsOf(raw, "r1")).toMatchObject([{ signal_name: "human_approval:first", status: "timed_out" }]);
    // Superseded is final: asking again is still a conflict and still changes nothing.
    expect(yield* failureCode(workflow.resolveApprovalGate(first, decision))).toBe("conflict");
    expect(runState(raw, "r1").status).toBe("queued");
  }));

  // @spec INV-DUR-017
  it.effect("refuses a reviewer's signal for a gate whose run moved on, storing no signal and superseding the gate", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    holdAtReview(db, { runId: "r1", gateId: "first" });
    raw.prepare(`UPDATE factory_runs SET status = 'queued' WHERE id = 'r1'`).run();

    const sent = workflow.sendSignal({
      runId: "r1",
      signalName: "human_approval:first",
      payloadJson: JSON.stringify({ decision: "rejected", reviewer: "ann" }),
      limits: signalLimits,
    });
    expect(yield* failureCode(sent)).toBe("conflict");
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", human_verdict: null });
    expect(annotationCount(raw, "r1")).toBe(0);
    expect(gatesOf(raw, "r1")).toEqual([{ gate_id: "first", status: "superseded" }]);
    expect(signalsOf(raw, "r1")).toMatchObject([{ signal_name: "human_approval:first", status: "timed_out" }]);
  }));

  // @spec INV-DUR-017
  it.effect("refuses the second gate of a run an earlier decision already moved on", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    finishEntry(db, startEntry(db, { runId: "r1", name: "draft", kind: "step", attempt: 1, workerId: "w1", at: AT }), { outcome: { ok: true, value: "v1" }, at: AT });
    const first = holdAtReview(db, { runId: "r1", gateId: "first" });
    // A second gate of the same pass: a worker re-entered review before the first was decided.
    raw.prepare(`UPDATE factory_runs SET status = 'running' WHERE id = 'r1'`).run();
    const second = holdAtReview(db, { runId: "r1", gateId: "second" });

    yield* workflow.resolveApprovalGate(second, { decision: "rewind", reviewer: "ann" });
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", human_verdict: "rewind" });
    const gates = [
      { gate_id: "first", status: "superseded" },
      { gate_id: "second", status: "resolved" },
    ];
    expect(gatesOf(raw, "r1")).toEqual(gates);
    expect(signalsOf(raw, "r1").filter(({ signal_name }) => signal_name === "human_approval:first")).toMatchObject([{ status: "timed_out" }]);
    expect(yield* failureCode(workflow.resolveApprovalGate(first, { decision: "approved", reviewer: "bob" }))).toBe(
      "conflict",
    );
    expect(runState(raw, "r1")).toMatchObject({ status: "queued", human_verdict: "rewind" });
    expect(annotationCount(raw, "r1")).toBe(1);
    expect(gatesOf(raw, "r1")).toEqual(gates);
  }));
});

describe("deciding a review that waits again under another approval", () => {
  // The workbench, the CLI and MCP all name the approval that they answer. Whoever saw the first draft has not seen the second.
  // @spec INV-DUR-017
  it.effect.each(["sent back by somebody else", "woken while it was held"])("is refused for the approval of before, once the run was %s", (how) => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    finishEntry(db, startEntry(db, { runId: "r1", name: "draft", kind: "step", attempt: 1, workerId: "w1", at: AT }), { outcome: { ok: true, value: "v1" }, at: AT });
    const first = holdAtReview(db, { runId: "r1", gateId: "look" });
    if (how === "sent back by somebody else") yield* workflow.resolveApprovalGate(first, { decision: "rewind", reviewer: "bob", note: "Shorter" });
    raw.prepare(`UPDATE factory_runs SET status = 'running' WHERE id = 'r1'`).run();
    const second = holdAtReview(db, { runId: "r1", gateId: "look" });
    const before = annotationCount(raw, "r1");
    for (const decision of ["approved", "rejected", "rewind"] as const) expect(yield* failureCode(workflow.resolveApprovalGate(first, { decision, reviewer: "ann" }))).toBe("conflict");
    expect(annotationCount(raw, "r1")).toBe(before);
    expect((yield* workflow.listPendingApprovals("r1")).map(({ id }) => id)).toEqual([second]);
    expect(runState(raw, "r1").status).toBe("waiting-human-review");
  }));
});

describe("what a reviewer says with a decision", () => {
  const said = { tags: ["hands"], data: { likeness: 2, faults: ["Lip sync"] } };

  // @spec INV-DUR-030
  it.effect("is kept with the review it was given at, and is the value the workflow gets", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1", score: 90 });
    const approvalId = holdAtReview(db, { runId: "r1", gateId: "cut" });
    yield* makeDurableWorkflow(db).resolveApprovalGate(approvalId, { decision: "approved", reviewer: "ann", note: "Good", ...said });
    const { annotations } = yield* makeAnnotations(db).list({ runId: "r1" }, { limit: 5 });
    expect(annotations).toMatchObject([{ factoryId: "f1", verdict: "good", reviewer: "ann", note: "Good", review: "cut", judgePassed: true, ...said }]);
    const entry = findEntry(db, "r1", "cut");
    expect(entry && entryOutcome(entry)).toEqual({ ok: true, value: { by: "ann", note: "Good", ...said, automatic: false } });
  }));

  /** The two ways a decision reaches the review "cut" of a run. */
  const decideVia = (db: ControlPlaneSqlite, via: "route" | "signal", runId: string, approvalId: string) => {
    const decision = { decision: "approved", reviewer: "ann", note: "Good", ...said } as const;
    const workflow = makeDurableWorkflow(db);
    return via === "route"
      ? Effect.asVoid(workflow.resolveApprovalGate(approvalId, decision))
      : Effect.asVoid(workflow.sendSignal({ runId, signalName: "human_approval:cut", payloadJson: JSON.stringify(decision), limits: signalLimits }));
  };

  // @spec INV-DUR-030
  it.effect("is the same whether it comes to the review or as a signal", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    const kept = (via: "route" | "signal") => Effect.gen(function* () {
      seedRun(raw, { id: via, score: 90 });
      yield* decideVia(db, via, via, holdAtReview(db, { runId: via, gateId: "cut" }));
      const { annotations } = yield* makeAnnotations(db).list({ runId: via }, { limit: 5 });
      const entry = findEntry(db, via, "cut");
      return { said: annotations.map(({ id: _id, runId: _run, createdAt: _at, ...more }) => more), value: entry && entryOutcome(entry) };
    });
    const byRoute = yield* kept("route");
    expect(byRoute.said).toMatchObject([{ note: "Good", ...said }]);
    expect(yield* kept("signal")).toEqual(byRoute);
  }));

  /** A file somebody uploaded to a run, and how a browser may name it in an answer: only its id is believed. */
  const upload = (db: ControlPlaneSqlite, runId: string, id: string, filename: string, mimeType = "image/png") => {
    recordArtifact(db, { id, runId, filename, mimeType, backend: "local-fs", storageKey: filename, uri: `file:///uploads/${runId}/${filename}`, sha256: `sha-${filename}`, bytes: 10, retentionClass: "attachment" }, AT);
    return { claimed: { artifactId: id, name: "claimed.png", mimeType: "image/png", url: "https://elsewhere.example/claimed.png", bytes: 1, sha256: "claimed" }, kept: { artifactId: id, name: filename, mimeType, url: `/v1/artifacts/${runId}/${filename}`, bytes: 10, sha256: `sha-${filename}` } };
  };
  const decidedVia = (db: ControlPlaneSqlite, via: "route" | "signal", approvalId: string, decision: ApprovalDecision) =>
    via === "route"
      ? Effect.asVoid(makeDurableWorkflow(db).resolveApprovalGate(approvalId, decision))
      : Effect.asVoid(makeDurableWorkflow(db).sendSignal({ runId: "r1", signalName: "human_approval:cut", payloadJson: JSON.stringify(decision), limits: signalLimits }));

  // @spec INV-DUR-030
  it.effect("holds the pictures and films a reviewer attached, as the control plane knows them", () => Effect.gen(function* () {
    for (const via of ["route", "signal"] as const) {
      const { raw, db } = openDurableWorkflowDb();
      seedRun(raw, { id: "r1" });
      const hands = upload(db, "r1", "art_hands", "hands.png");
      const cut = upload(db, "r1", "art_cut", "cut.mp4", "video/mp4");
      const approvalId = holdAtReview(db, { runId: "r1", gateId: "cut" });
      yield* decidedVia(db, via, approvalId, { decision: "approved", reviewer: "ann", attachments: [hands.claimed, cut.claimed] });
      const { annotations } = yield* makeAnnotations(db).list({ runId: "r1" }, { limit: 5 });
      expect(annotations, via).toMatchObject([{ verdict: "good", review: "cut", note: null, attachments: [hands.kept, cut.kept] }]);
      const entry = findEntry(db, "r1", "cut");
      expect(entry && entryOutcome(entry), via).toEqual({ ok: true, value: { by: "ann", attachments: [hands.kept, cut.kept], automatic: false } });
    }
  }));

  // @spec INV-DUR-030
  it.effect("is refused when what it attaches is no picture or film of the run, and nothing of it is kept", () => Effect.gen(function* () {
    for (const via of ["route", "signal"] as const) {
      const { raw, db } = openDurableWorkflowDb();
      for (const id of ["r1", "r2"]) seedRun(raw, { id });
      const own = upload(db, "r1", "art_hands", "hands.png");
      const elsewhere = upload(db, "r2", "art_other", "other.png");
      const text = upload(db, "r1", "art_text", "notes.txt", "text/plain");
      const approvalId = holdAtReview(db, { runId: "r1", gateId: "cut" });
      const state = () => ({ run: runState(raw, "r1"), said: annotationCount(raw, "r1"), gates: gatesOf(raw, "r1"), signals: signalsOf(raw, "r1"), finished: findEntry(db, "r1", "cut")?.finished_seq });
      const before = state();
      const many = Array.from({ length: 21 }, () => own.claimed);
      for (const attachments of [[own.claimed, elsewhere.claimed], [text.claimed], [{ ...own.claimed, artifactId: "art_gone" }], many]) {
        expect(yield* failureCode(decidedVia(db, via, approvalId, { decision: "rewind", reviewer: "ann", note: "Look", attachments })), via).toBe("bad_request");
        expect(state(), via).toEqual(before);
      }
    }
  }));

  // @spec INV-DUR-030
  it.effect("is kept with the decision or not at all", () => Effect.gen(function* () {
    for (const via of ["route", "signal"] as const) {
      const { raw, db } = openDurableWorkflowDb();
      seedRun(raw, { id: "r1" });
      const approvalId = holdAtReview(db, { runId: "r1", gateId: "cut" });
      const state = () => ({
        run: runState(raw, "r1"),
        said: annotationCount(raw, "r1"),
        gates: gatesOf(raw, "r1"),
        signals: signalsOf(raw, "r1"),
        finished: findEntry(db, "r1", "cut")?.finished_seq,
        events: count(raw, `SELECT COUNT(*) AS n FROM factory_events`),
      });
      const before = state();
      raw.exec(`CREATE TRIGGER refuse_run BEFORE UPDATE ON factory_runs BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      expect(yield* failureCode(decideVia(db, via, "r1", approvalId)), via).toBe("db_error");
      expect(state(), via).toEqual(before);
      raw.exec("DROP TRIGGER refuse_run");
      expect(yield* failureCode(decideVia(db, via, "r1", approvalId)), via).toBe("succeeded");
      expect(state(), via).toMatchObject({ run: { status: "queued", human_verdict: "good" }, said: 1, gates: [{ status: "resolved" }] });
    }
  }));

  // @spec INV-DUR-030
  it.effect("goes to the step the run is sent back to", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const approvalId = reviewedPass(db, "r1");
    yield* workflow.resolveApprovalGate(approvalId, { decision: "rewind", reviewer: "ann", rewindToStage: "draft", note: "Fix the hands", ...said });
    expect(lastSentBack(db, "r1")).toEqual({ step: "draft", note: "Fix the hands", ...said });

    // Nothing but a note: no empty tags, fields or attachments are handed on.
    seedRun(raw, { id: "r2" });
    yield* workflow.resolveApprovalGate(reviewedPass(db, "r2"), { decision: "rewind", reviewer: "ann", note: "Again", tags: [], data: {}, attachments: [] });
    expect(lastSentBack(db, "r2")).toEqual({ step: "layout", note: "Again" });

    // A picture alone says what should change.
    seedRun(raw, { id: "r3" });
    const hands = upload(db, "r3", "art_hands", "hands.png");
    yield* workflow.resolveApprovalGate(reviewedPass(db, "r3"), { decision: "rewind", reviewer: "ann", attachments: [hands.claimed] });
    expect(lastSentBack(db, "r3")).toEqual({ step: "layout", note: "", attachments: [hands.kept] });
  }));

  // @spec INV-DUR-030
  it("is kept until that step has finished well, whatever other steps and other runs do meanwhile", () => {
    const { raw, db } = openDurableWorkflowDb();
    const minute = (n: number) => `2026-12-21T01:0${n}:00.000Z`;
    const finish = (runId: string, name: string, ok: boolean, at: string) =>
      finishEntry(db, startEntry(db, { runId, name, kind: "step", attempt: 2, workerId: "w1", at }), { outcome: ok ? { ok, value: name } : { ok, error: { signature: "busy", message: "" } }, at });
    const sendBack = (toStage: string, note: string, at: string) =>
      recordDecidedGate(db, { runId: "r1", factoryId: "fac", gateId: toStage, decision: "rewind", toStage, note, by: "ann", at });
    for (const id of ["r1", "r2"]) seedRun(raw, { id });
    sendBack("draft", "Shorter", minute(1));
    sendBack("image", "Brighter", minute(2));
    finish("r2", "draft", true, minute(3));
    finish("r1", "image", true, minute(3));
    expect(lastSentBack(db, "r1")).toEqual({ step: "draft", note: "Shorter" });
    expect(lastSentBack(db, "r1", "image")).toBeUndefined();
    expect(lastSentBack(db, "r2")).toBeUndefined();
    finish("r1", "draft", false, minute(4));
    expect(lastSentBack(db, "r1", "draft")).toEqual({ step: "draft", note: "Shorter" });
  });
});

/** What the run's first pass left: four steps, then the review it waits at. Returns the gate's approval id. */
const reviewedPass = (db: ControlPlaneSqlite, runId: string): string => {
  for (const name of ["research", "draft", "eval", "layout"]) {
    finishEntry(db, startEntry(db, { runId, name, kind: "step", attempt: 1, workerId: "w1", at: AT }), { outcome: { ok: true, value: name }, at: AT });
  }
  return holdAtReview(db, { runId, gateId: "review" });
};

const JournalRows = Schema.Array(Schema.Struct({ activity_name: Schema.String, status: Schema.String }));
const journalOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(JournalRows)(
    raw.prepare(`SELECT activity_name, status FROM workflow_journal WHERE run_id = ? ORDER BY rowid`).all(runId),
  );

describe("rewinding a run", () => {
  // @spec INV-DUR-018
  it.effect("refuses a rewind to a step the run never had with bad_request, changing nothing", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const gate = reviewedPass(db, "r1");
    const before = { run: runState(raw, "r1"), journal: journalOf(raw, "r1"), signals: signalsOf(raw, "r1") };

    const rewind = { decision: "rewind", reviewer: "ann", rewindToStage: "polish" } as const;
    expect(yield* failureCode(workflow.resolveApprovalGate(gate, rewind))).toBe("bad_request");
    const viaSignal = workflow.sendSignal({
      runId: "r1",
      signalName: "human_approval:review",
      payloadJson: JSON.stringify(rewind),
      limits: signalLimits,
    });
    expect(yield* failureCode(viaSignal)).toBe("bad_request");

    expect({ run: runState(raw, "r1"), journal: journalOf(raw, "r1"), signals: signalsOf(raw, "r1") }).toEqual(before);
    expect(gatesOf(raw, "r1")).toEqual([{ gate_id: "review", status: "pending" }]);
    expect(annotationCount(raw, "r1")).toBe(0);
  }));

  // @spec INV-DUR-018
  it.effect("forgets the target step and everything that came after it in the decision's transaction", () => Effect.gen(function* () {
    for (const via of ["route", "signal"] as const) {
      const { raw, db } = openDurableWorkflowDb();
      const workflow = makeDurableWorkflow(db);
      seedRun(raw, { id: "r1" });
      const gate = reviewedPass(db, "r1");

      const rewind = { decision: "rewind", reviewer: "ann", rewindToStage: "eval" } as const;
      if (via === "route") {
        yield* workflow.resolveApprovalGate(gate, rewind);
      } else {
        yield* workflow.sendSignal({
          runId: "r1",
          signalName: "human_approval:review",
          payloadJson: JSON.stringify(rewind),
          limits: signalLimits,
        });
      }

      expect(runState(raw, "r1"), via).toMatchObject({ status: "queued", current_stage: "eval", human_verdict: "rewind" });
      expect(journalOf(raw, "r1"), via).toEqual([
        { activity_name: "research", status: "completed" },
        { activity_name: "draft", status: "completed" },
        { activity_name: "eval", status: "invalidated" },
        { activity_name: "layout", status: "invalidated" },
        { activity_name: "review", status: "invalidated" },
      ]);
      // The freed names let the rewound steps run again.
      expect(findEntry(db, "r1", "eval"), via).toBeUndefined();
      const [event] = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ payload_json: Schema.String })))(
        raw
          .prepare(`SELECT payload_json FROM factory_events WHERE run_id = 'r1' ORDER BY rowid DESC LIMIT 1`)
          .all(),
      );
      expect(yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(event?.payload_json ?? "{}"), via).toMatchObject({
        fromStatus: "waiting-human-review",
        toStatus: "queued",
        invalidatedJournalKeys: JSON.stringify(["step:r1:eval", "step:r1:layout", "step:r1:review"]),
      });
    }
  }));
});
