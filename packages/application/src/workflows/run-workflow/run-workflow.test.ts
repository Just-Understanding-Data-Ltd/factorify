import { Effect, Logger } from "effect";
import { describe, expect, it, vi } from "vitest";
import { defaultFactorifyConfig } from "@factorify/config";
import { MAX_ENTRY_VALUE_CHARS } from "@factorify/sdk/protocol";
import { sweepControlPlane } from "../maintenance";
import { registerVerticalPlugin } from "../plugins";
import { factory, failed, later, NEVER_SLOWS, ok, reopen, t, useWorkflowTest } from "./testing";
import type { ControlPlaneError } from "../../platform/schemas";
import { execute } from "../../platform/testing";
import { cancelRun, terminateRun } from "../../features/runs/run-control";
import { listRunEntries, resumeRun } from "../../features/runs/use-cases";
import { claimRun, completeStage, deregisterWorker, listWorkers } from "../../features/workers/use-cases";

useWorkflowTest();

/** Put a run down for another version of the article workflow, or for no workflow at all. */
const pinTo = (runId: string, version: number | null) =>
  t.db.raw.prepare(`UPDATE factory_runs SET manifest_json = ? WHERE id = ?`).run(JSON.stringify(version ? { workflow: { name: "article", version } } : {}), runId);

describe("opening a run", () => {
  it("gives the worker the input, arm, rubric and pass mark, and every finished entry on a later attempt", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1", "fac", { topic: "tides" });
    const first = yield* t.take("r1");
    expect(yield* first.open()).toEqual({
      workflow: { name: "article", version: 1 },
      title: "r1",
      input: { topic: "tides" },
      arm: { tone: "dry" },
      armId: "arm-1",
      rubric: '["clear"]',
      passMark: 80,
      finished: [],
    });
    yield* first.startStep("a");
    yield* first.step("b", { words: 3 });
    yield* first.finishStep("a", failed("no_source"));
    expect((yield* first.open()).finished).toEqual([
      { name: "b", kind: "step", outcome: ok({ words: 3 }) },
      { name: "a", kind: "step", outcome: failed("no_source") },
    ]);
  })));

  // @spec INV-WF-006
  it("refuses a run without a workflow, a missing run and a worker without the lease", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    pinTo("r1", null);
    const open = (runId: string, workerId = "w1", attempt = run.attempt) => t.code(t.deps.runWorkflow.open(workerId, { runId, attempt }));
    expect(yield* open("r1")).toBe("bad_request");
    expect(yield* open("nope")).toBe("not_found");
    yield* t.push("r2");
    yield* t.take("r2");
    expect(yield* open("r2", "w2")).toBe("conflict");
    expect(yield* open("r2", "w1", 2)).toBe("conflict");
  })));
});

describe("steps", () => {
  // @spec INV-WF-001
  it("runs a step once: a finished one answers with its outcome, and the first outcome stands", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    expect(yield* run.startStep("write")).toEqual({ next: "run", runSpentMillicents: 0 });
    expect(yield* run.finishStep("write", ok("one"), { costMillicents: 40 })).toEqual({ next: "continue", outcome: ok("one") });
    expect(yield* run.finishStep("write", ok("two"), { costMillicents: 40 })).toEqual({ next: "continue", outcome: ok("one") });
    expect(yield* run.startStep("write")).toEqual({ next: "finished", outcome: ok("one") });
    expect(yield* run.startStep("next")).toEqual({ next: "run", runSpentMillicents: 40 });
    // The repeated report cost nothing more and was announced once.
    expect(t.spendOf("r1")).toBe(40);
    expect(t.eventsOf("r1", "run_stage_completed")).toHaveLength(1);
    expect(t.runRow("r1").current_stage).toBe("next");
  })));

  it("keeps what a step notes while it is under way, and corrects the estimate a job was charged with", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("clip");
    yield* run.startStep("clip##job-1");
    yield* run.finishStep("clip##job-1", ok({ requestId: "req-1" }), { costMillicents: 4000, providerId: "p" });
    expect(t.runRow("r1").current_stage).toBe("clip");
    yield* run.startStep("clip##job-1-paid");
    yield* run.finishStep("clip##job-1-paid", ok(3500), { costMillicents: -500, providerId: "p" });
    yield* run.finishStep("clip##job-1-paid", ok(3500), { costMillicents: -500, providerId: "p" });
    expect(t.spendOf("r1")).toBe(3500);
    expect(t.runRow("r1").cost_millicents).toBe(3500);
    // A step that is not finished does not hide its notes from the next attempt.
    expect((yield* run.open()).finished.map(({ name }) => name)).toEqual(["clip##job-1", "clip##job-1-paid"]);
  })));

  it("numbers starts and finishes with one counter, whatever order parallel steps end in", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("a");
    yield* run.startStep("b");
    yield* run.startStep("c");
    yield* run.finishStep("c", ok());
    yield* run.finishStep("a", ok());
    yield* run.step("d");
    yield* run.finishStep("b", ok());
    expect((yield* t.entries("r1")).map((e) => [e.name, e.startedSeq, e.finishedSeq])).toEqual([
      ["a", 1, 5],
      ["b", 2, 8],
      ["c", 3, 4],
      ["d", 6, 7],
    ]);
  })));

  // @spec INV-WF-005
  it("records an event pair and a span for each step, with its spend, score and file, and the verdict on the run", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    const artifact = { uri: "/v1/artifacts/r1/a.md", sha256: "ab", mimeType: "text/markdown", bytes: 9 };
    yield* run.startStep("write");
    yield* run.finishStep("write", ok(), { costMillicents: 120, providerId: "p", artifact });
    yield* run.judge("judge", 71, 2);
    expect(t.eventsOf("r1", "run_stage_started").map((e) => e.stageId)).toEqual(["write", "judge"]);
    expect(t.eventsOf("r1", "run_stage_completed")).toMatchObject([
      { stageId: "write", ok: true, durationMs: 5, costMillicents: 120, rubricScore: null, artifactUri: artifact.uri },
      { stageId: "judge", ok: true, costMillicents: 0, rubricScore: 71, blockers: 2 },
    ]);
    const spans = yield* t.deps.workflow.listEntriesForRun("r1");
    expect(spans).toMatchObject([
      { name: "write", kind: "step", artifact, costMillicents: 120, workerId: "w1", attempt: 1, durationMs: 5 },
      { name: "judge", kind: "eval", score: 71, blockers: 2 },
    ]);
    const stored = t.db.raw.prepare(`SELECT stage_id, stage_kind, status FROM run_spans WHERE run_id = 'r1' ORDER BY rowid`).all();
    expect(stored.map((s) => ({ ...s }))).toEqual([
      { stage_id: "write", stage_kind: "step", status: "ok" },
      { stage_id: "judge", stage_kind: "eval", status: "ok" },
    ]);
    expect(t.runRow("r1")).toMatchObject({ rubric_score: 71, blocker_count: 2, cost_millicents: 120 });
  })));

  // @spec INV-WF-005
  it("saves all of a finished step or nothing of it", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    const refuse = (what: string) => t.db.raw.exec(`CREATE TRIGGER refuse BEFORE ${what} BEGIN SELECT RAISE(ABORT, 'full'); END`);
    const artifact = { uri: "/v1/artifacts/r1/a.md", sha256: "ab", mimeType: "text/markdown", bytes: 9 };
    const write = run.finishStep("write", ok("a"), { costMillicents: 40, artifact });
    const judge = run.finishStep("judge", ok({ score: 90 }), { kind: "eval", costMillicents: 2, score: 90 });
    const files = () => t.deps.runArtifacts.listForRun("r1").pipe(Effect.map((all) => all.map(({ uri }) => uri)));

    yield* run.startStep("write");
    refuse("INSERT ON artifacts");
    expect(yield* Effect.isFailure(write)).toBe(true);
    expect([yield* t.journal("r1"), t.spendOf("r1"), t.runRow("r1").cost_millicents]).toEqual([["write:running"], 0, 0]);
    t.db.raw.exec("DROP TRIGGER refuse");
    yield* write;
    expect([yield* t.journal("r1"), t.spendOf("r1"), t.runRow("r1").cost_millicents, yield* files()]).toEqual([["write:completed"], 40, 40, [artifact.uri]]);

    yield* run.startStep("judge", "eval");
    refuse("UPDATE OF rubric_score ON factory_runs");
    expect(yield* Effect.isFailure(judge)).toBe(true);
    expect([yield* t.journal("r1"), t.spendOf("r1"), t.runRow("r1").rubric_score]).toEqual([["write:completed", "judge:running"], 40, null]);
    t.db.raw.exec("DROP TRIGGER refuse");
    yield* judge;
    expect([yield* t.journal("r1"), t.spendOf("r1"), t.runRow("r1").rubric_score]).toEqual([["write:completed", "judge:completed"], 42, 90]);
  })));

  // @spec INV-WF-087
  it("keeps no input, prompt or answer in a step's events and spans", () => Effect.runPromise(Effect.gen(function* () {
    const secret = "the moon is cheese";
    yield* t.push("r1", "fac", { topic: secret });
    const run = yield* t.take("r1");
    yield* run.step("write", secret);
    yield* run.startStep("send");
    yield* run.finishStep("send", failed("refused", secret), { sessionId: "s1", costMillicents: 3 });
    const told = t.db.raw.prepare(`SELECT * FROM factory_events WHERE event_type LIKE 'run_stage_%'`).all();
    const spans = t.db.raw.prepare(`SELECT * FROM run_spans`).all();
    expect([told.length, spans.length]).toEqual([4, 2]);
    expect(JSON.stringify([told, spans])).toContain("refused");
    expect(JSON.stringify([told, spans])).not.toContain(secret);
  })));

  // @spec INV-WF-087
  it("starts a step and keeps its outcome when its events and span cannot be written, and logs that", () => {
    const logged: Array<string> = [];
    return Effect.runPromise(Effect.gen(function* () {
      yield* t.push("r1");
      const run = yield* t.take("r1");
      for (const table of ["factory_events", "run_spans"]) t.db.raw.exec(`CREATE TRIGGER no_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'full'); END`);
      expect(yield* run.startStep("write")).toMatchObject({ next: "run" });
      expect(yield* run.finishStep("write", ok("a"))).toEqual({ next: "continue", outcome: ok("a") });
      expect(logged).toEqual(Array(3).fill(expect.stringMatching(/Could not record a step's event or span[^]*full/)));
      // The span is still tried when the event cannot be written.
      t.db.raw.exec("DROP TRIGGER no_run_spans");
      yield* run.step("title");
      expect(yield* t.journal("r1")).toEqual(["write:completed", "title:completed"]);
      expect(t.db.raw.prepare(`SELECT stage_id FROM run_spans`).all().map((span) => span["stage_id"])).toEqual(["title"]);
    }).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => logged.push(String(message)))]))));
  });

  // @spec INV-WF-007, INV-WF-040
  it("records what a stopped step had cost, once, and keeps no outcome for it", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("draw");
    expect(yield* run.stopStep("draw", 25)).toEqual({ recorded: true });
    expect(yield* run.stopStep("draw", 25)).toEqual({ recorded: false });
    expect(yield* t.code(run.stopStep("never-started", 3))).toBe("bad_request");
    expect(t.spendOf("r1")).toBe(28);
    // The next step is told of it, so a spend cap counts it.
    expect(yield* run.startStep("next")).toEqual({ next: "run", runSpentMillicents: 28 });
    expect(yield* t.entries("r1")).toMatchObject([{ name: "draw", status: "running", costMillicents: 25, finishedSeq: null }, { name: "next" }]);
    expect(t.eventsOf("r1", "run_stage_completed")).toEqual([]);
  })));

  // @spec INV-WF-005
  it("refuses a step that was never started, one name for two kinds, and a value too large to keep", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    expect(yield* t.code(run.finishStep("write", ok()))).toBe("bad_request");
    yield* run.startStep("write");
    expect(yield* t.code(run.finishStep("write", ok(), { kind: "eval" }))).toBe("bad_request");
    expect(yield* t.code(run.ask({ kind: "signal", name: "write" }))).toBe("bad_request");
    // The money a refused report names was still spent.
    expect(yield* t.code(run.finishStep("write", ok("x".repeat(MAX_ENTRY_VALUE_CHARS)), { costMillicents: 7 }))).toBe("payload_too_large");
    expect(t.spendOf("r1")).toBe(7);
    expect(yield* run.finishStep("write", ok("x".repeat(MAX_ENTRY_VALUE_CHARS - 2)))).toMatchObject({ next: "continue" });
  })));
});

// @spec INV-WF-088
describe("a call that a worker sends again", () => {
  /** What the control plane keeps of r1. */
  const kept = () => [
    t.runRow("r1"),
    ...["workflow_journal", "factory_events", "run_spans", "spend_entries", "step_usage", "workflow_signals", "approval_gates", "run_activities", "artifacts", "run_closings"].map((table) =>
      t.db.raw.prepare(`SELECT * FROM ${table} WHERE run_id = 'r1' ORDER BY rowid`).all(),
    ),
    t.db.raw.prepare(`SELECT id FROM factory_runs WHERE parent_run_id = 'r1'`).all(),
  ];
  /** Make a call twice, and answer with both replies once the second has changed nothing. */
  const twice = <A>(call: Effect.Effect<A, ControlPlaneError>) =>
    Effect.gen(function* () {
      const reply = Effect.catch(call, ({ code }) => Effect.succeed(code));
      const first = yield* reply;
      const before = kept();
      later(1000);
      const again = yield* reply;
      expect(kept()).toEqual(before);
      return [first, again];
    });
  const busy = { signature: "http_503", message: "busy" };

  it("changes and announces nothing more, and answers with how a step or wait stands, or that the attempt has ended", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    const started = { next: "run", runSpentMillicents: 0 };
    expect(yield* twice(run.startStep("write"))).toEqual([started, started]);
    const finished = { next: "continue", outcome: ok("one") };
    const usage = [{ providerId: "claude", authMode: "oauth", ok: true, listPriceMillicents: 70, durationMs: 9 }] as const;
    expect(yield* twice(run.finishStep("write", ok("one"), { costMillicents: 40, usage }))).toEqual([finished, finished]);
    yield* run.startStep("cut");
    expect(yield* twice(run.stopStep("cut", 5, { usage }))).toEqual([{ recorded: true }, { recorded: false }]);
    yield* t.send("r1", "go", "now");
    const waits = [{ kind: "child", name: "part", factoryId: "fac", title: "Part", input: {} }, { kind: "timer", name: "nap", durationMs: 60_000 }, { kind: "review", name: "ok" }] as const;
    for (const wait of waits) expect(yield* twice(run.ask(wait)), wait.kind).toEqual([{ state: "waiting" }, { state: "waiting" }]);
    const gone = { state: "ready", outcome: ok("now") };
    expect(yield* twice(run.ask({ kind: "signal", name: "go" }))).toEqual([gone, gone]);
    expect(yield* twice(run.waitFor("ok"))).toEqual(["waiting-human-review", "conflict"]);
    yield* t.decide("r1", "ok", "approved");
    expect(yield* twice((yield* t.take("r1")).finish())).toEqual(["passed", "conflict"]);
  })));

  it("announces a try that failed for now once, and the next one again", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("write");
    expect(yield* twice(run.finishStep("write", { ok: false, error: busy }, { retryable: true, costMillicents: 5 }))).toEqual([{ next: "retry" }, { next: "retry" }]);
    expect(yield* t.journal("r1")).toEqual(["write:running"]);
    expect(yield* twice(run.retry("write", busy))).toEqual(["queued", "conflict"]);
    later(3_600_000);
    const second = yield* t.take("r1");
    yield* twice(second.startStep("write"));
    yield* twice(second.finishStep("write", { ok: false, error: busy }, { retryable: true, costMillicents: 5 }));
    expect([t.eventsOf("r1", "run_stage_started").length, t.eventsOf("r1", "run_stage_completed").length, t.spendOf("r1")]).toEqual([2, 2, 10]);
  })));
});

describe("a lease that moved on", () => {
  // @spec INV-WF-007
  it("counts what a completion reports once on the run and its arm, also after the step did, and after the lease was lost", () => Effect.runPromise(Effect.gen(function* () {
    const armCost = () => t.db.raw.prepare(`SELECT total_cost_millicents AS cost FROM bandit_arms WHERE id = 'arm-1'`).get()?.["cost"];
    const complete = (runId: string, stageId: string) =>
      t.deps.queueAndon.completeWorkerRun("w1", { runId, attempt: 1, stageId, ok: false, errorSignature: "boom", durationMs: 5, costMillicents: 40 });
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("write");
    yield* run.stopStep("write", 40);
    yield* complete("r1", "write");
    expect([t.spendOf("r1"), t.runRow("r1").cost_millicents, armCost()]).toEqual([40, 40, 40]);

    yield* t.push("r2");
    yield* t.take("r2");
    yield* terminateRun.run(t.deps, { runId: "r2" });
    expect(yield* t.code(complete("r2", "write"))).toBe("conflict");
    expect(yield* t.code(complete("r2", "write"))).toBe("conflict");
    expect([t.spendOf("r2"), t.runRow("r2").cost_millicents, armCost()]).toEqual([40, 40, 80]);
  })));

  // @spec INV-WF-006, INV-WF-007
  it("refuses every call once the lease has run out, also before anything has noticed that, and counts only the money", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("write");
    const kept = () => t.db.raw.prepare(`SELECT * FROM workflow_journal WHERE run_id = 'r1'`).all();
    const before = [t.runRow("r1"), kept()];
    later(3_600_000);
    const answers = yield* Effect.all([
      t.code(run.open()),
      t.code(run.startStep("write")),
      t.code(run.startStep("next")),
      t.code(run.finishStep("write", ok())),
      t.code(run.stopStep("write", 0)),
      t.code(run.ask({ kind: "timer", name: "nap", durationMs: 0 })),
      t.code(run.elsewhere("write", [])),
      t.code(run.finish()),
    ]);
    expect(new Set(answers)).toEqual(new Set(["conflict"]));
    expect([t.runRow("r1"), kept()]).toEqual(before);
    for (const _ of [1, 2]) expect(yield* t.code(run.finishStep("write", ok(), { costMillicents: 30 }))).toBe("conflict");
    expect(t.spendOf("r1")).toBe(30);
    expect(kept()).toEqual(before[1]);
  })));

  // @spec INV-WF-141
  it("takes back once what a job cost less than was noted for it, when the attempt that said so had lost the run", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const old = yield* t.take("r1");
    yield* old.startStep("clip");
    yield* old.startStep("clip##job-1");
    yield* old.finishStep("clip##job-1", ok({ requestId: "req-1" }), { costMillicents: 4000, providerId: "p" });
    yield* old.startStep("clip##job-1-paid");
    later(3_600_000);
    expect(yield* t.code(old.finishStep("clip##job-1-paid", ok(3500), { costMillicents: -500, providerId: "p" }))).toBe("conflict");
    expect(t.spendOf("r1")).toBe(4000);
    yield* sweepControlPlane(t.deps, new Date());
    later(3_600_000);
    yield* t.register("w2");
    // The next attempt asks about the same job, and hears the same.
    const now = yield* t.take("r1", "w2");
    yield* now.startStep("clip");
    yield* now.startStep("clip##job-1-paid");
    yield* now.finishStep("clip##job-1-paid", ok(3500), { costMillicents: -500, providerId: "p" });
    expect(t.spendOf("r1")).toBe(3500);
    expect(t.runRow("r1").cost_millicents).toBe(3500);
  })));

  // @spec INV-WF-006, INV-WF-007
  it("changes nothing for the old attempt except what its step cost, once, while the new one carries on", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const old = yield* t.take("r1");
    yield* old.step("plan", "p");
    yield* old.startStep("write");
    later(3_600_000);
    yield* sweepControlPlane(t.deps, new Date());
    yield* t.register("w2");
    later(3_600_000);
    yield* t.register("w2");
    const now = yield* t.take("r1", "w2");
    expect(now.attempt).toBe(2);
    expect((yield* now.open()).finished.map((f) => f.name)).toEqual(["plan"]);
    expect(yield* now.startStep("write")).toMatchObject({ next: "run" });

    expect(yield* t.code(old.finishStep("write", ok("old"), { costMillicents: 30 }))).toBe("conflict");
    expect(yield* t.code(old.finishStep("write", ok("old"), { costMillicents: 30 }))).toBe("conflict");
    expect(t.spendOf("r1")).toBe(30);
    // The same cost in its other form is still the same cost, and a step nobody else reported counts.
    expect(yield* t.code(old.stopStep("write", 30))).toBe("conflict");
    expect(yield* t.code(old.stopStep("draw", 4))).toBe("conflict");
    expect(t.spendOf("r1")).toBe(34);
    expect(yield* t.code(old.ask({ kind: "timer", name: "t", durationMs: 1 }))).toBe("conflict");
    expect(yield* t.code(old.leave({ reason: "waiting", names: ["t"] }))).toBe("conflict");
    expect(yield* t.code(old.finish(ok()))).toBe("conflict");
    // An attempt this run never had cannot charge it.
    const never = t.attemptOf("r1", 9);
    expect(yield* t.code(never.finishStep("write", ok(), { costMillicents: 500 }))).toBe("conflict");
    expect(yield* t.code(never.stopStep("write", 500))).toBe("conflict");
    expect(t.spendOf("r1")).toBe(34);

    expect(yield* now.finishStep("write", ok("new"))).toEqual({ next: "continue", outcome: ok("new") });
    expect(yield* now.finish()).toBe("passed");
    expect(yield* t.journal("r1")).toEqual(["plan:completed", "write:completed"]);
  })));
});

describe("retries", () => {
  // @spec INV-WF-007, INV-WF-008
  it("puts a retryable failure off with the configured backoff and runs only that step again", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const first = yield* t.take("r1");
    yield* first.step("plan");
    yield* first.startStep("write");
    expect(yield* first.finishStep("write", failed("http_503"), { retryable: true, costMillicents: 5 })).toEqual({ next: "retry" });
    expect(yield* first.retry("write", { signature: "http_503", message: "provider down" })).toBe("queued");
    const waiting = t.runRow("r1");
    expect(Date.parse(waiting.not_before ?? "") - Date.now()).toBe(defaultFactorifyConfig.retry.initialIntervalSec * 1000);
    expect(waiting).toMatchObject({ current_stage: "write", leased_by_worker: null });
    expect(yield* t.claim()).toBeNull();

    later(defaultFactorifyConfig.retry.initialIntervalSec * 1000);
    const second = yield* t.take("r1");
    expect((yield* second.open()).finished.map((f) => f.name)).toEqual(["plan"]);
    expect(yield* second.startStep("write")).toEqual({ next: "run", runSpentMillicents: 5, startedBefore: true });
    yield* second.finishStep("write", ok("text"), { costMillicents: 5 });
    const write = (yield* t.entries("r1")).at(-1);
    expect(write).toMatchObject({ name: "write", attempt: 2, costMillicents: 10, status: "completed" });
  })));

  // @spec INV-WF-009, INV-WF-028
  it("saves the failure once the attempts are used up, and a failure that is not retryable at once", () => Effect.runPromise(Effect.gen(function* () {
    yield* reopen(NEVER_SLOWS);
    yield* t.push("r1");
    const { maxAttempts } = defaultFactorifyConfig.retry;
    for (let n = 1; n < maxAttempts; n += 1) {
      const run = yield* t.take("r1");
      yield* run.startStep("write");
      expect(yield* run.finishStep("write", failed("http_503"), { retryable: true })).toEqual({ next: "retry" });
      yield* run.retry("write", { signature: "http_503", message: "down" });
      later(defaultFactorifyConfig.retry.maxIntervalSec * 1000);
      yield* t.register("w1");
    }
    const last = yield* t.take("r1");
    yield* last.startStep("write");
    expect(yield* last.finishStep("write", failed("http_503"), { retryable: true })).toEqual({ next: "continue", outcome: failed("http_503") });
    // The workflow may catch that and do something else.
    yield* last.startStep("fallback");
    expect(yield* last.finishStep("fallback", failed("bad_input"))).toEqual({ next: "continue", outcome: failed("bad_input") });
    expect(yield* last.finish(failed("bad_input", "nothing to write about"))).toBe("failed");
    expect(t.runRow("r1").last_error).toContain("nothing to write about");
  })));

  // A subscription has room again after hours. Five tries within eight minutes only fail the run, and every run queued behind it.
  // @spec INV-DISPATCH-086
  it("keeps a run whose agent has reached its usage limit until there is room again", () => Effect.runPromise(Effect.gen(function* () {
    yield* reopen(NEVER_SLOWS);
    yield* t.push("r1");
    const until = Date.now() + 5 * 3_600_000;
    while (Date.now() < until) {
      const run = yield* t.take("r1");
      yield* run.startStep("write");
      expect(yield* run.finishStep("write", failed("provider_rate_limit_claude"), { retryable: true }), `${(until - Date.now()) / 60_000} minutes before there is room`).toEqual({ next: "retry" });
      yield* run.retry("write", { signature: "provider_rate_limit_claude", message: "usage limit reached" });
      later(Math.max(Date.parse(t.runRow("r1").not_before ?? "") - Date.now(), 1000));
      yield* t.register("w1");
    }
    yield* (yield* t.take("r1")).step("write");
  })));

  /** Lose the lease of the run's current attempt, and wait until it may be claimed again. */
  const loseLease = Effect.fnUntraced(function* () {
    later(3_600_000);
    yield* sweepControlPlane(t.deps, new Date());
    later(defaultFactorifyConfig.retry.maxIntervalSec * 1000);
    yield* t.register("w1");
  });
  const { maxAttempts } = defaultFactorifyConfig.retry;

  // @spec INV-DISPATCH-009
  it("leaves a step under way open when its worker is stopped during the last attempt", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    for (let n = 1; n < maxAttempts; n += 1) {
      const run = yield* t.take("r1");
      yield* run.startStep("train");
      yield* loseLease();
    }
    const last = yield* t.take("r1");
    yield* last.startStep("train");
    yield* deregisterWorker.run(t.deps, { workerId: "w1" });
    expect(t.runRow("r1").status).toBe("queued");
    yield* t.register("w1");
    const again = yield* t.take("r1");
    expect((yield* again.open()).finished).toEqual([]);
    yield* again.startStep("train");
    expect(yield* again.finishStep("train", { ok: true, value: "trained" })).toMatchObject({ next: "continue", outcome: { ok: true } });
  })));

  // @spec INV-DISPATCH-051
  it("gives the workflow the failure worker_lost of the steps whose last attempt went with its worker", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const first = yield* t.take("r1");
    yield* first.step("reserve");
    // The loser of a race that an earlier attempt left behind.
    yield* first.startStep("loser");
    yield* loseLease();
    for (let n = 2; n <= maxAttempts; n += 1) {
      const run = yield* t.take("r1");
      yield* run.startStep("train");
      yield* run.startStep("judge", "eval");
      yield* run.step("train##job", n);
      yield* run.startStep("train##unsaid");
      if (n === maxAttempts) later(3_600_000);
      yield* n === maxAttempts ? sweepControlPlane(t.deps, new Date()) : loseLease();
    }
    const lost = failed("worker_lost", `Its worker, w1, went away, and no attempt was left after ${maxAttempts}`);
    // It waits as after a first try, because what comes next has its own.
    expect(t.runRow("r1")).toMatchObject({ status: "queued", not_before: new Date(Date.now() + 30_000).toISOString() });
    later(30_000);
    yield* t.register("w1");
    const last = yield* t.take("r1");
    expect((yield* last.open()).finished.filter(({ outcome }) => !outcome.ok)).toEqual([
      { name: "train", kind: "step", outcome: lost },
      { name: "judge", kind: "eval", outcome: lost },
    ]);
    expect((yield* t.entries("r1")).find(({ name }) => name === "loser")).toMatchObject({ status: "running" });
    // The workflow gives back what it reserved, and ends with the failure it was given. Neither its arm nor its queue is to blame.
    yield* last.step("release");
    expect(yield* last.finish(lost)).toBe("failed");
    expect(t.arm()).toMatchObject({ trials: 0 });
    expect(t.db.raw.prepare(`SELECT consecutive_failures AS n FROM queues WHERE id = 'default'`).get()).toEqual({ n: 0 });
    // Resumed, it does those steps again.
    yield* t.resume("r1");
    expect(yield* (yield* t.take("r1")).startStep("train")).toMatchObject({ next: "run" });
  })));

  // The times of what came before are all later than those of the tries that follow, so times cannot tell their order.
  // @spec INV-DISPATCH-085
  it.each([
    ["finished a step", (run: Effect.Success<ReturnType<typeof t.take>>) => Effect.andThen(run.step("write"), run.elsewhere("next", []))],
    ["was resumed", (run: Effect.Success<ReturnType<typeof t.take>>) => Effect.andThen(run.finish(failed("bad_input")), t.resume("r1"))],
  ])("counts each try of a run that %s while the clock was years ahead", (_, before) => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const now = Date.now();
    vi.setSystemTime(new Date("2036-01-01T00:00:00.000Z"));
    yield* t.register("w1");
    // This one is over, and is not among the tries of what comes next.
    yield* t.take("r1");
    yield* loseLease();
    yield* before(yield* t.take("r1"));
    vi.setSystemTime(now);
    yield* t.register("w1");
    for (let n = 1; n <= maxAttempts; n += 1) {
      expect(t.runRow("r1").status).toBe("queued");
      yield* t.take("r1");
      yield* loseLease();
    }
    expect(t.runRow("r1")).toMatchObject({ status: "failed", last_error: "max_attempts_exceeded" });
  })));

  // @spec INV-DISPATCH-051
  it("fails a run with max_attempts_exceeded when its last attempt is lost with no step under way", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    for (let n = 1; n <= maxAttempts; n += 1) {
      const run = yield* t.take("r1");
      if (n < maxAttempts) yield* run.startStep("write");
      yield* loseLease();
    }
    expect(t.runRow("r1")).toMatchObject({ status: "failed", last_error: "max_attempts_exceeded" });
  })));

  it("counts a try that only noted a paid job, so that a job which keeps failing is not paid for without end", () => Effect.runPromise(Effect.gen(function* () {
    yield* reopen(NEVER_SLOWS);
    yield* t.push("r1");
    const { maxAttempts } = defaultFactorifyConfig.retry;
    for (let n = 1; n <= maxAttempts; n += 1) {
      const run = yield* t.take("r1");
      yield* run.startStep("clip");
      yield* run.step(`clip##job-${n}`);
      const reply = yield* run.finishStep("clip", failed("job_failed"), { retryable: true });
      expect(reply.next).toBe(n < maxAttempts ? "retry" : "continue");
      if (n < maxAttempts) yield* run.retry("clip", { signature: "job_failed", message: "The model fell over" });
      later(defaultFactorifyConfig.retry.maxIntervalSec * 1000);
      yield* t.register("w1");
    }
  })));

  // @spec INV-WF-010
  it("gives each step its own attempts, however many attempts earlier steps and waits took", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const { maxAttempts } = defaultFactorifyConfig.retry;
    for (let n = 0; n < maxAttempts + 2; n += 1) {
      const run = yield* t.take("r1");
      yield* run.step(`part-${n}`);
      yield* run.elsewhere("next", []);
      later(1000);
    }
    // Moving on does not count either when nothing was finished in between.
    for (let n = 0; n < maxAttempts + 2; n += 1) {
      yield* (yield* t.take("r1")).elsewhere("write", []);
      later(1000);
    }
    const run = yield* t.take("r1");
    yield* run.startStep("write");
    expect(yield* run.finishStep("write", failed("http_503"), { retryable: true })).toEqual({ next: "retry" });
  })));

  // @spec INV-DISPATCH-009, INV-WF-010
  it("waits as after a first loss again, once a step was finished since the last one", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const loseIt = Effect.gen(function* () {
      yield* t.take("r1");
      t.db.raw.prepare(`UPDATE factory_runs SET lease_expires_at = ? WHERE id = 'r1'`).run(new Date().toISOString());
      yield* sweepControlPlane(t.deps, new Date());
      const waitMs = Date.parse(t.runRow("r1").not_before ?? "") - Date.now();
      later(waitMs);
      yield* t.register("w1");
      return waitMs / 1000;
    });
    expect([yield* loseIt, yield* loseIt]).toEqual([30, 60]);
    const run = yield* t.take("r1");
    yield* run.step("write");
    yield* run.elsewhere("next", []);
    expect(yield* loseIt).toBe(30);
  })));
});

describe("claiming", () => {
  // @spec INV-WF-024
  it("offers a run only to a worker that registered its workflow at that version", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.register("other", { workflows: ["article@2", "poster@1"] });
    yield* t.register("none", { workflows: [] });
    yield* t.push("r1");
    expect(yield* t.claim("other")).toBeNull();
    expect(yield* t.claim("none")).toBeNull();
    expect((yield* t.claim("w1"))?.id).toBe("r1");
  })));

  // @spec INV-WF-024
  it("skips runs a worker cannot take without holding back the ones after them", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.register("next", { workflows: ["article@2"] });
    for (const id of ["none", "r1", "r2", "r3"]) {
      yield* t.push(id);
      later(1000);
    }
    pinTo("none", null);
    pinTo("r2", 2);
    expect((yield* t.claim("next"))?.id).toBe("r2");
    expect(yield* t.claim("next")).toBeNull();
    expect((yield* t.claim("w1"))?.id).toBe("r1");
    expect((yield* t.claim("w1"))?.id).toBe("r3");
    // Nothing could carry out a run without a workflow, so no worker is handed it.
    expect(yield* t.claim("w1")).toBeNull();
  })));

  // @spec INV-WF-026
  it("hands a run on to a worker with the capabilities its next step needs, and with room for them", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.register("gpu", { capabilities: ["gpu"] });
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.step("write");
    expect(yield* run.elsewhere("render", ["gpu"])).toBe("queued");
    expect(t.runRow("r1")).toMatchObject({ required_capabilities: '["gpu"]', current_stage: "render" });
    expect(yield* t.claim("w1")).toBeNull();
    expect(yield* t.claim("gpu", [])).toBeNull();
    expect((yield* t.claim("gpu", ["gpu"]))?.id).toBe("r1");
    // The need was for that one step: the next worker says afresh what it cannot do.
    expect(t.runRow("r1").required_capabilities).toBeNull();
  })));

  // @spec INV-DISPATCH-006, INV-WF-026
  it("gives a run that needs two capabilities only to a worker that has both, with room in each", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.register("gpu", { capabilities: ["gpu"] });
    yield* t.register("both", { capabilities: ["gpu", "render"] });
    yield* t.push("r1");
    yield* (yield* t.take("r1")).elsewhere("film", ["gpu", "render"]);
    expect(yield* t.claim("gpu")).toBeNull();
    expect(yield* t.claim("both", ["gpu"])).toBeNull();
    expect((yield* t.claim("both", ["gpu", "render"]))?.id).toBe("r1");
  })));

  // @spec INV-DISPATCH-006, INV-DISPATCH-068, INV-WF-062
  it("tells a worker what the first run in line needs that it had no room for, and gives it the next one", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.register("gpu", { capabilities: ["film", "thumb"] });
    const ask = (workerId: string, available: ReadonlyArray<string>) => claimRun.run(t.deps, { workerId, available });
    for (const [id, needs] of [["r1", "film"], ["r2", "thumb"], ["r3", "render"]] as const) {
      yield* t.push(id);
      yield* (yield* t.take(id)).elsewhere("next", [needs]);
      later(1000);
    }
    expect(yield* ask("gpu", ["thumb"])).toMatchObject({ job: { id: "r2" }, passedOver: ["film"] });
    expect(yield* ask("gpu", [])).toEqual({ job: null, passedOver: ["film"] });
    // Not what this worker never registered.
    expect(yield* ask("w1", [])).toEqual({ job: null });
    expect((yield* ask("gpu", ["film"])).job?.id).toBe("r1");
    expect(yield* ask("gpu", ["film", "thumb"])).toEqual({ job: null });
  })));

  // @spec INV-WF-062, INV-WF-064
  it("passes over a run that needs all of what a worker has no room for together, and gives it the next one", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.register("gpu", { capabilities: ["film", "render", "agent"] });
    const available = ["film", "render", "agent"];
    const ask = (noRoomFor?: ReadonlyArray<ReadonlyArray<string>>) => claimRun.run(t.deps, { workerId: "gpu", available, noRoomFor });
    for (const [id, needs] of [["r1", ["film", "render", "agent"]], ["r2", ["render"]], ["r3", ["film", "agent"]]] as const) {
      yield* t.push(id);
      yield* (yield* t.take(id)).elsewhere("next", needs);
      later(1000);
    }
    const together = [["film", "render"]];
    expect(yield* ask(together)).toMatchObject({ job: { id: "r2" }, passedOver: ["film", "render", "agent"] });
    expect(yield* ask([...together, ["agent", "film"]])).toEqual({ job: null, passedOver: ["film", "render", "agent"] });
    expect((yield* ask(together)).job?.id).toBe("r3");
    // A worker that says nothing of it, as an older one, is given the first.
    expect((yield* ask()).job?.id).toBe("r1");
  })));

  // @spec INV-DISPATCH-053
  it("gives one run to one of two workers that ask at once", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.register("w2");
    yield* t.push("r1");
    const jobs = yield* Effect.all([t.claim("w1"), t.claim("w2")], { concurrency: "unbounded" });
    expect(jobs.filter((job) => job !== null)).toHaveLength(1);
  })));

  it("lists what each worker registered", () => Effect.runPromise(Effect.gen(function* () {
    const { workers } = yield* listWorkers.run(t.deps, {});
    expect(workers).toMatchObject([{ worker_id: "w1", workflows_json: '["article@1"]' }]);
  })));
});

describe("finishing", () => {
  it("records how long the attempt that ended took, whether it passed, failed or is tried again", () => Effect.runPromise(Effect.gen(function* () {
    const took = (runId: string, eventType: string) => t.eventsOf(runId, eventType).map((event) => ("durationMs" in event ? event.durationMs : undefined));
    yield* t.push("good");
    const good = yield* t.take("good");
    later(20_000);
    yield* good.finish();
    expect(took("good", "run_passed")).toEqual([20_000]);

    yield* t.push("bad");
    const first = yield* t.take("bad");
    later(4000);
    yield* first.retry("write", { signature: "busy", message: "Busy" });
    expect(took("bad", "run_transitioned")).toEqual([4000]);
    later(60_000);
    const second = yield* t.take("bad");
    later(5000);
    yield* second.finish(failed("broken"));
    expect(took("bad", "run_failed")).toEqual([5000]);
  })));

  it("never says that an attempt or a child run took less than no time, when the clock was put back meanwhile", () => Effect.runPromise(Effect.gen(function* () {
    const parent = yield* t.begin("r1");
    yield* parent.ask({ kind: "child", name: "part", factoryId: "fac", title: "Part", input: {} });
    const childId = (yield* t.entries("r1")).find(({ name }) => name === "part")?.childRunId ?? "";
    yield* parent.waitFor("part");
    const child = yield* t.take(childId);
    later(-3_600_000);
    yield* child.finish();
    const took = t.db.raw.prepare(`SELECT activity_kind, duration_ms FROM run_activities WHERE ? IN (run_id, child_run_id) ORDER BY activity_kind`).all(childId);
    expect(took.map((row) => ({ ...row }))).toEqual([{ activity_kind: "attempt", duration_ms: 0 }, { activity_kind: "child_workflow", duration_ms: 0 }]);
  })));

  it("keeps a value as the run's file, text as text and anything else as JSON, until the run ends with another", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    yield* (yield* t.take("r1")).finish(ok("# Tides"));
    expect(t.runRow("r1").status).toBe("passed");
    expect(t.runRow("r1").final_artifact_uri).toMatch(/\.md$/);
    later(1000);
    yield* t.push("r2");
    yield* (yield* t.take("r2")).finish(ok({ words: 3 }));
    expect(t.runRow("r2").final_artifact_uri).toMatch(/\.json$/);
    later(1000);
    yield* t.push("r3");
    yield* (yield* t.take("r3")).finish(ok(null));
    expect(t.runRow("r3")).toMatchObject({ status: "passed", final_artifact_uri: null });
    // One that ends again with nothing to keep has the file of the time before.
    const { final_artifact_uri: kept } = t.runRow("r1");
    yield* t.resume("r1");
    yield* (yield* t.take("r1")).finish(failed("no_source"));
    expect(t.runRow("r1")).toMatchObject({ status: "failed", final_artifact_uri: kept });
  })));

  it("keeps the text of a factory that makes tables, pages or drawings as a file of that kind", () => Effect.runPromise(Effect.gen(function* () {
    t.deps.db.raw.prepare(`UPDATE factories SET output_type = 'text/csv'`).run();
    yield* t.push("r1");
    yield* (yield* t.take("r1")).finish(ok("name,size\n"));
    const uri = t.runRow("r1").final_artifact_uri ?? "";
    expect(uri).toMatch(/\.csv$/);
    expect(yield* t.deps.runArtifacts.listForRun("r1")).toMatchObject([{ uri, mime_type: "text/csv" }]);
  })));

  // @spec INV-WF-027
  it("fails a run whose last verdict is below the pass mark or has blockers, keeping its work", () => Effect.runPromise(Effect.gen(function* () {
    for (const [runId, score, blockers] of [
      ["low", 79, 0],
      ["blocked", 95, 1],
    ] as const) {
      yield* t.push(runId);
      const run = yield* t.take(runId);
      yield* run.step("write");
      yield* run.judge("judge-1", 90);
      yield* run.judge("judge-2", score, blockers);
      expect(yield* run.finish(ok("text")), runId).toBe("failed");
      expect(t.runRow(runId).current_stage).toBe("judge-2");
      expect(t.runRow(runId).final_artifact_uri).toContain(runId);
      expect(t.runRow(runId).last_error).toContain(`scored ${score} with ${blockers} blockers`);
    }
    yield* t.push("ok");
    const run = yield* t.take("ok");
    yield* run.judge("judge-1", 10, 3);
    yield* run.judge("judge-2", 80);
    expect(yield* run.finish()).toBe("passed");
  })));

  // @spec INV-WF-027
  it("lets no worker end a run as passed by giving it back, and names the call that asks its judge", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.judge("check", 10, 3);
    const givenBack = { workerId: "w1", runId: "r1", attempt: run.attempt, stageId: "check", durationMs: 1 };
    const refused = yield* Effect.flip(execute(t.deps, "workers.complete", { ...givenBack, ok: true, rubricScore0to100: 100, blockerCount: 0 }));
    expect(refused.code).toBe("bad_request");
    expect(refused.message).toContain("finish-run");
    expect(yield* run.finish()).toBe("failed");
    expect(t.runRow("r1")).toMatchObject({ rubric_score: 10, blocker_count: 3 });
    expect(t.arm()).toEqual({ trials: 1, successes: 0, reward_sum: 0 });
  })));
});

/** Deploy the vertical again with this rubric. */
const deployRubric = (passThreshold: number, criteriaJson: string) =>
  registerVerticalPlugin(t.db, { id: "test", name: "Test", version: "2", factories: [], arms: [], rubrics: [{ id: "rb", name: "Rubric", version: "2", passThreshold, criteriaJson }] });

describe("another rubric is deployed while a run is under way", () => {
  // @spec INV-DUR-006
  // @spec INV-WF-027
  it("judges the run by the pass mark and the criteria it was created with, also when it is resumed", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("good");
    yield* t.push("poor");
    yield* deployRubric(90, '["short"]');
    const good = yield* t.take("good");
    expect(yield* good.open()).toMatchObject({ passMark: 80, rubric: '["clear"]' });
    yield* good.judge("check", 85);
    expect(yield* good.finish()).toBe("passed");

    yield* deployRubric(50, '["short"]');
    const poor = yield* t.take("poor");
    yield* poor.judge("check", 75);
    expect(yield* poor.finish()).toBe("failed");
    expect(t.runRow("poor").last_error).toContain("the pass mark is 80");
    yield* t.resume("poor", "check");
    expect(yield* (yield* t.take("poor")).open()).toMatchObject({ passMark: 80, rubric: '["clear"]' });

    yield* t.push("next");
    expect(yield* (yield* t.take("next")).open()).toMatchObject({ passMark: 50, rubric: '["short"]' });
  })));

  // @spec INV-DUR-006
  it("lets the factory's rule approve by the pass mark of the run, but asks a person as soon as the factory wants one", () => Effect.runPromise(Effect.gen(function* () {
    const mode = (approvalMode: "auto_approve" | "needs_human_approve") =>
      registerVerticalPlugin(t.db, { id: "rule", name: "Rule", version: "1", rubrics: [], arms: [], factories: [factory("rule", { approvalMode })] });
    yield* mode("auto_approve");
    const run = yield* t.begin("r1", "rule");
    yield* run.judge("check", 85);
    yield* deployRubric(90, "[]");
    expect((yield* run.ask({ name: "first", kind: "review" })).state).toBe("ready");
    yield* mode("needs_human_approve");
    expect((yield* run.ask({ name: "second", kind: "review" })).state).toBe("waiting");
  })));

  // @spec INV-DUR-006
  it("judges a run that has no pass mark of its own, from an earlier version, by the factory's", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    pinTo("r1", 1);
    yield* deployRubric(90, '["short"]');
    const run = yield* t.take("r1");
    expect(yield* run.open()).toMatchObject({ passMark: 90, rubric: '["short"]' });
    yield* run.judge("check", 85);
    expect(yield* run.finish()).toBe("failed");
  })));

  it("says that a run whose manifest cannot be read carries out no workflow", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    t.db.raw.exec(`UPDATE factory_runs SET manifest_json = 'cut off' WHERE id = 'r1'`);
    expect(yield* t.code(run.open())).toBe("bad_request");
  })));
});

describe("control of a run", () => {
  // @spec INV-WF-029
  it("answers cancel at the next step or wait once a cancellation is requested, and ends cancelled however it is left", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("write");
    yield* cancelRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" });
    yield* run.finishStep("write", ok());
    expect(yield* run.startStep("next")).toEqual({ next: "cancel" });
    for (const wait of [
      { kind: "child", name: "part", factoryId: "fac", title: "Part", input: {} },
      { kind: "timer", name: "nap", durationMs: 1 },
      { kind: "review", name: "ok" },
    ] as const) {
      expect(yield* run.ask(wait), wait.kind).toEqual({ state: "cancelled" });
    }
    expect(yield* t.journal("r1")).toEqual(["write:completed"]);
    expect(t.db.raw.prepare(`SELECT id FROM factory_runs WHERE parent_run_id = 'r1'`).all()).toEqual([]);
    expect(yield* run.finish(ok("late"))).toBe("cancelled");

    for (const [runId, leave] of [
      ["w", (r: typeof run) => r.waitFor("t")],
      ["e", (r: typeof run) => r.elsewhere("x", [])],
      ["f", (r: typeof run) => r.retry("x", { signature: "s", message: "m" })],
      // How an older worker gives up an attempt whose wait was answered with "cancelled".
      ["o", (r: typeof run) => completeStage.run(t.deps, { workerId: "w1", runId: r.runId, attempt: r.attempt, stageId: "x", ok: false, durationMs: 1, errorSignature: "journal_refused" }).pipe(Effect.map(({ status }) => status))],
    ] as const) {
      later(1000);
      yield* t.push(runId);
      const held = yield* t.take(runId);
      yield* held.ask({ kind: "timer", name: "t", durationMs: 60_000 });
      yield* cancelRun.run(t.deps, { runId, actor: "alice", reason: "stop" });
      expect(yield* leave(held), runId).toBe("cancelled");
      expect(yield* t.journal(runId), runId).toEqual(["t:forgotten"]);
    }
  })));

  it("clears what a terminated run waited for, so nothing wakes it", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.ask({ kind: "timer", name: "t", durationMs: 1000 });
    expect(yield* run.waitFor("t")).toBe("sleeping");
    yield* terminateRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" });
    expect(yield* t.journal("r1")).toEqual(["t:forgotten"]);
    later(5000);
    yield* sweepControlPlane(t.deps, new Date());
    expect(t.runRow("r1").status).toBe("terminated");
  })));

  it("goes back to the queue when its worker stops answering, and keeps what it had finished", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    yield* (yield* t.take("r1")).step("write");
    later(3_600_000);
    yield* sweepControlPlane(t.deps, new Date());
    expect(t.runRow("r1").status).toBe("queued");
    expect(yield* t.journal("r1")).toEqual(["write:completed"]);
  })));

  it("times out while it waits, and the late answer changes nothing", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.deps.queueAndon.pushBatch("default", { factoryId: "fac", executionTimeoutSec: 60, items: [{ runId: "r1", title: "r1", payloadJson: "{}" }] });
    const run = yield* t.take("r1");
    yield* run.ask({ kind: "timer", name: "long", durationMs: 3_600_000 });
    yield* run.waitFor("long");
    later(61_000);
    yield* sweepControlPlane(t.deps, new Date());
    expect(t.runRow("r1").status).toBe("timed_out");
    later(3_600_000);
    yield* sweepControlPlane(t.deps, new Date());
    expect(t.runRow("r1").status).toBe("timed_out");
    expect(yield* t.journal("r1")).toEqual(["long:forgotten"]);
  })));

  it("loses its entries with the rest of its history once it has been closed long enough", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.step("write");
    yield* run.finish();
    later((defaultFactorifyConfig.retention.closedRunHistoryDays + 1) * 86_400_000);
    // Nothing was recorded for so long, so the clock is believed an hour after something was (INV-DISPATCH-057).
    yield* t.push("r2");
    later(3_600_000);
    yield* sweepControlPlane(t.deps, new Date());
    expect(yield* t.entries("r1")).toEqual([]);
    expect(t.runRow("r1").status).toBe("passed");
  })));

  // @spec INV-DISPATCH-065
  it("closes an operator's message that no step was left to answer, once its workflow has finished", () => Effect.runPromise(Effect.gen(function* () {
    const say = (sessionId: string, role: "user" | "assistant" | "system", contentText: string, metadataJson?: string) =>
      t.deps.agentTranscripts.recordMessage("r1", { sessionId, stageId: sessionId, role, contentText, metadataJson });
    const lastSaid = (sessionId: string) =>
      t.deps.agentTranscripts.listMessages("r1", { sessionId }).pipe(Effect.map((messages) => messages.at(-1)));
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* say("draft", "user", "Shorter, please");
    yield* say("chat", "user", "Hello?");
    yield* say("chat", "assistant", "Hello.");
    yield* say("plan", "user", "Plan it", '{"askedBy":"factory"}');
    // A run that failed can be resumed, and its step then answers.
    yield* run.finish(failed("bad_key"));
    expect(yield* lastSaid("draft")).toMatchObject({ role: "user" });
    yield* resumeRun.run(t.deps, { runId: "r1" });
    expect(yield* (yield* t.take("r1")).finish()).toBe("passed");
    const note = yield* lastSaid("draft");
    expect(note).toMatchObject({ role: "system", turn_index: 1 });
    expect(note?.content_text).toContain("no step was left to answer");
    expect(yield* lastSaid("chat")).toMatchObject({ role: "assistant" });
    expect(yield* lastSaid("plan")).toMatchObject({ role: "user" });
  })));

  it("keeps whom a step asked and with which settings, also when it failed", () => Effect.runPromise(Effect.gen(function* () {
    const agents = [
      { agent: "writer", instanceId: "claude-work", model: "opus", reasoning: "high", options: { fastMode: true } },
      { instanceId: "codex" },
    ] as const;
    yield* t.push("r1");
    const run = yield* t.take("r1");
    for (const [name, outcome] of [["write", ok("text")], ["check", failed("agent_failed")]] as const) {
      yield* run.startStep(name);
      yield* run.finishStep(name, outcome, { agents });
    }
    yield* run.step("publish");
    expect((yield* t.entries("r1")).map((entry) => entry.agents)).toEqual([agents, agents, undefined]);
  })));

  it("lists a run's entries for the workbench, and answers not_found for no run", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    yield* (yield* t.take("r1")).step("write", "text");
    const { entries } = yield* listRunEntries.run(t.deps, { runId: "r1" });
    expect(entries).toMatchObject([{ name: "write", kind: "step", status: "completed", outcome: ok("text"), startedSeq: 1, finishedSeq: 2 }]);
    expect(yield* t.code(listRunEntries.run(t.deps, { runId: "nope" }))).toBe("not_found");
  })));

  // @spec INV-WF-093
  it.each([
    ["cancelled", () => cancelRun.run(t.deps, { runId: "r1" })],
    ["terminated", () => terminateRun.run(t.deps, { runId: "r1" })],
    ["timed_out", () => {
      t.db.raw.exec("UPDATE factory_runs SET execution_timeout_sec = 3600");
      later(7_200_000);
      return sweepControlPlane(t.deps, new Date());
    }],
  ] as const)("ends a run that waits at once, and leaves nothing for a worker to undo: %s", (status, end) => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask({ kind: "review", name: "ok" });
    yield* run.waitFor("ok");
    yield* end();
    expect(t.runRow("r1").status).toBe(status);
    yield* t.register("w1");
    expect(yield* t.claim()).toBeNull();
  })));
});

describe("resuming", () => {
  // @spec INV-WF-020, INV-DUR-005
  it("continues a failed run from its journal, trying only what failed again", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.step("plan");
    yield* run.startStep("write");
    yield* run.finishStep("write", failed("bad_key"));
    yield* run.finish(failed("bad_key"));
    yield* resumeRun.run(t.deps, { runId: "r1" });
    expect(yield* t.journal("r1")).toEqual(["plan:completed", "write:forgotten"]);
    const again = yield* t.take("r1");
    const opened = yield* again.open();
    expect(opened.finished.map((f) => f.name)).toEqual(["plan"]);
    expect(opened.feedback).toBeUndefined();
    expect(yield* again.startStep("write")).toMatchObject({ next: "run" });
  })));

  // @spec INV-WF-020, INV-DUR-005
  it("tries again what failed also when it is sent back to a step that did not use it", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.step("plan");
    yield* run.startStep("text");
    yield* run.startStep("image");
    yield* run.finishStep("image", failed("no_stock"));
    yield* run.finishStep("text", ok("draft"));
    yield* run.finish(failed("no_stock"));
    yield* t.resume("r1", "text");
    expect(yield* t.journal("r1")).toEqual(["plan:completed", "text:forgotten", "image:forgotten"]);
  })));

  // @spec INV-WF-020, INV-WF-021
  it("reruns from a named step with the operator's note and what the step made before, and keeps parallel siblings", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("text");
    yield* run.startStep("image");
    yield* run.finishStep("text", ok("first text"));
    yield* run.step("proofread");
    yield* run.finishStep("image", ok("img"));
    yield* run.step("join");
    expect(yield* run.finish()).toBe("passed");

    expect(yield* t.code(resumeRun.run(t.deps, { runId: "r1", fromStage: "nope" }))).toBe("bad_request");
    yield* resumeRun.run(t.deps, { runId: "r1", fromStage: "text", note: "shorter" });
    // `image` started before `text` finished, so it cannot have used it. The rest came after.
    expect(yield* t.journal("r1")).toEqual(["text:forgotten", "image:completed", "proofread:forgotten", "join:forgotten"]);
    const again = yield* t.take("r1");
    const feedback = { step: "text", note: "shorter", previous: "first text" };
    expect((yield* again.open()).feedback).toEqual(feedback);
    // The step has not finished, so the attempt after is told the same.
    yield* again.elsewhere("text", []);
    const later = yield* t.take("r1");
    expect((yield* later.open()).feedback).toEqual(feedback);
    yield* later.step("text", "second");
    expect((yield* later.open()).feedback).toBeUndefined();
    expect((yield* t.entries("r1")).filter((e) => e.name === "text").map((e) => e.status)).toEqual(["forgotten", "completed"]);
  })));

  it("refuses a finished run that was made of stages, whether or not it names one", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    yield* terminateRun.run(t.deps, { runId: "r1", actor: "alice", reason: "stop" });
    t.db.raw.exec(`UPDATE factory_runs SET manifest_json = '{"stageIds":["write"]}' WHERE id = 'r1'`);
    for (const from of [{}, { fromStage: "write" }]) expect(yield* t.code(resumeRun.run(t.deps, { runId: "r1", ...from }))).toBe("bad_request");
    expect(t.runRow("r1").status).toBe("terminated");
  })));
});
