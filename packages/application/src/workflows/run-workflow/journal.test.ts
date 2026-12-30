import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { defaultFactorifyConfig } from "@factorify/config";
import { registerVerticalPlugin } from "../plugins";
import { cancelRun, terminateRun } from "../../features/runs/run-control";
import { resumeRun } from "../../features/runs/use-cases";
import { factory, failed, later, NEVER_SLOWS, ok, reopen, review, signal, t, useWorkflowTest } from "./testing";

useWorkflowTest();

/** The statuses of the signals of one name that a run holds or held, oldest first. */
const signalsOf = (runId: string, name: string) =>
  t.db.raw
    .prepare(`SELECT status FROM workflow_signals WHERE run_id = ? AND signal_name = ? ORDER BY rowid`)
    .all(runId, name)
    .map((row) => row["status"]);
/** Why the factory's rule approved a run's reviews, or left them to a person. */
const reasonsIn = (runId: string) =>
  ["approval_gates", "workflow_signals"].flatMap((table) =>
    t.db.raw.prepare(`SELECT note FROM ${table} WHERE run_id = ? AND note IS NOT NULL`).all(runId).map((row) => row["note"]),
  );

describe("steps", () => {
  it.effect("announces a step once for each attempt that starts it, and names the attempt that has it now", () => Effect.gen(function* () {
    yield* t.push("r1");
    const first = yield* t.take("r1");
    yield* first.startStep("write");
    yield* first.startStep("write");
    expect(t.eventsOf("r1", "run_stage_started")).toHaveLength(1);
    expect(yield* t.code(first.startStep("write", "eval"))).toBe("bad_request");

    yield* first.retry("write", { signature: "http_503", message: "busy" });
    later(3_600_000);
    yield* t.register("w2");
    const second = yield* t.take("r1", "w2");
    yield* second.startStep("write");
    expect(t.eventsOf("r1", "run_stage_started")).toHaveLength(2);
    expect(yield* t.entries("r1")).toMatchObject([{ name: "write", status: "running", attempt: 2, workerId: "w2" }]);
  }));

  // @spec INV-WF-082
  it.effect("records of a resumed run that a changed workflow left a step out, unless what is tried again had started before that finished", () => Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.step("film");
    yield* run.startStep("check");
    yield* run.finishStep("check", failed("off"));
    yield* run.step("cut");
    yield* run.finish(failed("bug"));
    yield* t.resume("r1");
    const { attempt } = yield* t.take("r1");
    const startInstead = (name: string, insteadOf: string) =>
      t.deps.runWorkflow.startStep("w1", { runId: "r1", attempt, name, kind: "step", insteadOf }).pipe(Effect.map(() => t.eventsOf("r1", "replay_diverged")));
    // What "check" says this time may make "cut" needless.
    expect(yield* startInstead("trim", "cut")).toEqual([]);
    expect(yield* startInstead("clip", "film")).toEqual([{ stageId: "clip", attempt, insteadOf: "film" }]);
  }));

  it.effect("keeps each part that a step told of as a span under the span of its step, once", () => Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("preview");
    const parts = [
      { kind: "contact-sheet", name: "round-1", ok: true, durationMs: 1200, waitedMs: 300, program: "sheets" },
      { kind: "contact-sheet", ok: true, durationMs: 2, cached: true },
      { kind: "render", ok: false, durationMs: 40, attempt: 2, model: "small", errorSignature: "renderer_crashed" },
    ];
    for (const _ of [1, 2]) yield* run.finishStep("preview", ok("drawn"), { durationMs: 5000, parts });
    const spans = yield* t.deps.runSpans.listForRun("r1");
    const ofStep = spans.find(({ stage_kind }) => stage_kind === "step");
    // A span begins as long before now as it took, so the longest comes first.
    const told = spans.filter(({ parent_span_id }) => parent_span_id !== null).sort((a, b) => b.duration_ms - a.duration_ms);
    expect(spans).toHaveLength(4);
    expect(told.map(({ parent_span_id }) => parent_span_id)).toEqual([ofStep?.span_id, ofStep?.span_id, ofStep?.span_id]);
    expect(told.map(({ stage_id, stage_kind, status, duration_ms, metadata_json }) => ({ stage_id, stage_kind, status, duration_ms, said: metadata_json }))).toEqual([
      { stage_id: "preview", stage_kind: "contact-sheet", status: "ok", duration_ms: 1200, said: JSON.stringify({ name: "round-1", waitedMs: 300, program: "sheets" }) },
      { stage_id: "preview", stage_kind: "render", status: "error", duration_ms: 40, said: JSON.stringify({ attempt: 2, model: "small", errorSignature: "renderer_crashed" }) },
      { stage_id: "preview", stage_kind: "contact-sheet", status: "ok", duration_ms: 2, said: JSON.stringify({ cached: 1 }) },
    ]);
  }));

  // @spec INV-WF-007
  it.effect("adds what a try cost to its entry once, and keeps the file it made with the run", () => Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("write");
    const artifact = { uri: "r2://media/runs/r1/attempt-1/a.md", sha256: "a".repeat(64), mimeType: "text/markdown", bytes: 3 };
    for (const _ of [1, 2]) yield* run.finishStep("write", ok("a"), { costMillicents: 30, artifact });
    expect(yield* t.entries("r1")).toMatchObject([{ costMillicents: 30 }]);
    expect((yield* t.deps.runArtifacts.listForRun("r1")).map(({ uri }) => uri)).toEqual([artifact.uri]);
  }));

  // @spec INV-WF-007
  it.effect("still counts what the last attempt's step cost when the run was ended under it", () => Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("write");
    yield* terminateRun.run(t.deps, { runId: "r1" });
    expect(yield* t.code(run.finishStep("write", ok(), { costMillicents: 30 }))).toBe("conflict");
    expect([t.spendOf("r1"), t.runRow("r1").cost_millicents]).toEqual([30, 30]);
  }));
});

describe("verdicts", () => {
  // @spec INV-WF-027
  it.effect("takes no verdict from a judge that failed", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.startStep("judge", "eval");
    yield* run.finishStep("judge", failed("no_answer"), { kind: "eval", score: 20, blockers: 1 });
    expect(t.runRow("r1")).toMatchObject({ rubric_score: null, blocker_count: 0 });
    expect(yield* run.finish()).toBe("passed");
  }));

  // @spec INV-WF-027
  it.effect.each([[90, "passed"], [20, "failed"]] as const)("goes by the verdict before a judge that failed: %i ends %s", ([score, status]) => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.judge("one", score);
    yield* run.startStep("two", "eval");
    yield* run.finishStep("two", failed("no_answer"), { kind: "eval" });
    expect(yield* run.finish()).toBe(status);
    if (status === "failed") expect(t.runRow("r1").last_error).toMatch(/"?one"?.*20.*80/);
  }));

  // @spec INV-WF-027
  it.effect("lets an approval overrule only the verdicts before it", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.judge("judge-draft", 20);
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    yield* t.decide("r1", "ok", "approved");
    const again = yield* t.take("r1");
    yield* again.judge("judge-final", 20);
    expect(yield* again.finish()).toBe("failed");
  }));

  // @spec INV-WF-015
  it.effect("approves by the factory's rule from its own minimum, or from the pass mark when something scored the work", () => Effect.gen(function* () {
    yield* registerVerticalPlugin(t.db, {
      id: "lenient",
      name: "Lenient",
      version: "1",
      rubrics: [],
      arms: [],
      factories: [factory("lenient", { approvalMode: "auto_approve" })],
    });
    const outcomes: Array<string> = [];
    for (const [factoryId, score, blockers] of [
      ["auto", 90, 0],
      ["auto", 89, 0],
      ["auto", 95, 1],
      ["lenient", 80, 0],
      ["lenient", 79, 0],
      ["lenient", null, 0],
    ] as const) {
      const runId = `r-${factoryId}-${score}`;
      const run = yield* t.begin(runId, factoryId);
      if (score !== null) yield* run.judge("judge", score, blockers);
      const { state } = yield* run.ask(review("ok"));
      if (state === "waiting") yield* run.waitFor("ok");
      outcomes.push(`${state}: ${reasonsIn(runId).join(" ")}`);
    }
    expect(outcomes).toEqual([
      "ready: Approved by the factory's rule. It scored 90 with 0 hard blockers, and the rule asks for 90 with none.",
      "waiting: Not approved by the factory's rule. It scored 89 with 0 hard blockers, and the rule asks for 90 with none.",
      "waiting: Not approved by the factory's rule. It scored 95 with 1 hard blocker, and the rule asks for 90 with none.",
      "ready: Approved by the factory's rule. It scored 80 with 0 hard blockers, and the rule asks for 80 with none.",
      "waiting: Not approved by the factory's rule. It scored 79 with 0 hard blockers, and the rule asks for 80 with none.",
      "ready: Approved by the factory's rule. Nothing scored it.",
    ]);
  }));

  // @spec INV-WF-105
  it.effect("holds no run and fails none where a person judges the work afterwards, and still keeps its score", () => Effect.gen(function* () {
    yield* registerVerticalPlugin(t.db, { id: "after", name: "After", version: "1", rubrics: [], arms: [], factories: [factory("after", { approvalMode: "review_after" })] });
    const run = yield* t.begin("r1", "after");
    yield* run.judge("judge", 20, 1);
    const reason = "Nobody was asked. A person approves or rejects this factory's work once it is done.";
    expect(yield* run.ask(review("ok"))).toEqual({ state: "ready", outcome: ok({ by: "system:auto_approve", note: reason, automatic: true }) });
    yield* run.judge("judge-again", 10, 2);
    expect(yield* run.finish()).toBe("passed");
    expect(t.runRow("r1")).toMatchObject({ rubric_score: 10, blocker_count: 2, last_error: null });
    expect(reasonsIn("r1")).toEqual([reason]);
  }));
});

describe("going back", () => {
  // @spec INV-WF-020
  it.effect("keeps a failure the workflow dealt with when a run that passed is resumed", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.startStep("extra");
    yield* run.finishStep("extra", failed("no_stock"));
    expect(yield* run.finish()).toBe("passed");
    yield* t.resume("r1");
    expect(yield* t.journal("r1")).toEqual(["write:completed", "extra:failed"]);
  }));

  // @spec INV-WF-020, INV-DUR-005
  it.effect("keeps a failure the workflow dealt with while the run has not ended, and tries it again once the run is cancelled", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.startStep("extra");
    yield* run.finishStep("extra", failed("no_stock"));
    yield* run.ask(signal("go"));
    expect(yield* run.waitFor("go")).toBe("sleeping");
    yield* t.resume("r1");
    expect(yield* t.journal("r1")).toEqual(["write:completed", "extra:failed", "go:waiting"]);
    yield* cancelRun.run(t.deps, { runId: "r1" });
    yield* t.resume("r1");
    expect(yield* t.journal("r1")).toEqual(["write:completed", "extra:forgotten", "go:forgotten"]);
  }));

  // @spec INV-DUR-005
  it.effect("withdraws the review of a run that is resumed instead of decided", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok");
    yield* t.resume("r1", "write");
    expect(yield* t.deps.workflow.listPendingApprovals()).toEqual([]);
  }));

  // @spec INV-DUR-005
  it.effect("offers a resumed run at once to any worker, whatever it was put down for", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.elsewhere("render", ["gpu"]);
    yield* t.resume("r1", "write");
    const again = yield* t.take("r1");
    yield* again.startStep("write");
    expect(yield* again.retry("write", { signature: "http_503", message: "busy" })).toBe("queued");
    expect(yield* t.claim()).toBeNull();
    yield* t.resume("r1", "write");
    expect((yield* t.claim())?.id).toBe("r1");
  }));

  // @spec INV-WF-010
  it.effect("gives a step its full number of attempts again after a resume", () => Effect.gen(function* () {
    yield* reopen(NEVER_SLOWS);
    yield* t.push("r1");
    const attempts = Array.from({ length: defaultFactorifyConfig.retry.maxAttempts }, (_, n) => n);
    const tryAll = Effect.fnUntraced(function* () {
      const ends: Array<string> = [];
      for (const _ of attempts) {
        const run = yield* t.take("r1");
        yield* run.startStep("write");
        ends.push(yield* run.retry("write", { signature: "http_503", message: "busy" }));
        later(3_600_000);
        yield* t.register("w1");
      }
      return ends;
    });
    const all = attempts.map((n) => (n === attempts.length - 1 ? "failed" : "queued"));
    expect(yield* tryAll()).toEqual(all);
    yield* t.resume("r1");
    later(1000);
    expect(yield* tryAll()).toEqual(all);
  }));

  // @spec INV-WF-010
  it.effect("does not count the tries an earlier step needed against the next one", () => Effect.gen(function* () {
    yield* reopen(NEVER_SLOWS);
    yield* t.push("r1");
    const busy = { signature: "http_503", message: "busy" };
    for (let n = 1; n < defaultFactorifyConfig.retry.maxAttempts; n += 1) {
      yield* (yield* t.take("r1")).retry("write", busy);
      later(3_600_000);
      yield* t.register("w1");
    }
    const run = yield* t.take("r1");
    yield* run.step("write");
    later(1000);
    expect(yield* run.retry("draw", busy)).toBe("queued");
  }));

  // @spec INV-WF-022
  it.effect("goes by itself to the last step that ended before the review was asked for, not one beside it", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.startStep("image");
    yield* run.ask(review("ok"));
    yield* run.finishStep("image", ok("img"));
    yield* run.waitFor("ok");
    yield* t.decide("r1", "ok", "rewind", { note: "shorter" });
    expect(yield* t.journal("r1")).toEqual(["write:forgotten", "image:forgotten", "ok:forgotten"]);
    expect((yield* (yield* t.take("r1")).open()).feedback).toEqual({ step: "write", note: "shorter", previous: "draft one" });
  }));

  // @spec INV-WF-021
  it.effect("shows a step what it made the last time, however often it is sent back", () => Effect.gen(function* () {
    let run = yield* t.begin("r1");
    for (const next of ["draft two", "draft three"]) {
      yield* run.finish();
      yield* resumeRun.run(t.deps, { runId: "r1", fromStage: "write", note: "again" });
      run = yield* t.take("r1");
      yield* run.step("write", next);
    }
    yield* run.finish();
    yield* resumeRun.run(t.deps, { runId: "r1", fromStage: "write", note: "again" });
    expect((yield* (yield* t.take("r1")).open()).feedback).toMatchObject({ previous: "draft three" });
  }));

  // @spec INV-WF-021
  it.effect("gives a resume's note to the step that the run was stopped in, though the resume names no step", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.startStep("draw");
    yield* terminateRun.run(t.deps, { runId: "r1", actor: "alice", reason: "too dark" });
    yield* resumeRun.run(t.deps, { runId: "r1", note: "brighter" });
    const again = yield* t.take("r1");
    expect((yield* again.open()).feedback).toEqual({ step: "draw", note: "brighter" });
    yield* again.step("draw");
    expect((yield* again.open()).feedback).toBeUndefined();
  }));

  it.effect("tells listeners about the child it cancels", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask({ kind: "child", name: "part", factoryId: "fac", title: "Part", input: {} });
    yield* run.ask(review("ok"));
    yield* run.waitFor("ok", "part");
    const childRunId = (yield* t.entries("r1")).find(({ name }) => name === "part")?.childRunId;
    const heard: Array<string> = [];
    t.deps.bus.subscribe((event) => heard.push(JSON.stringify(event)));
    yield* t.decide("r1", "ok", "rewind");
    expect(heard.some((event) => event.includes("run_cancelled") && event.includes(String(childRunId)))).toBe(true);
  }));
});

describe("signals and waits", () => {
  // @spec INV-WF-017
  it.effect("uses a signal up, also when it wakes the run, and stops showing a wait that was answered or forgotten", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* t.send("r1", "early", "a");
    expect(yield* run.ask(signal("early"))).toMatchObject({ state: "ready" });
    expect(signalsOf("r1", "early")).toEqual(["consumed"]);

    yield* run.ask(signal("answer"));
    yield* run.waitFor("answer");
    yield* t.send("r1", "answer", "b");
    expect(signalsOf("r1", "answer")).toEqual(["consumed"]);

    const again = yield* t.take("r1");
    yield* again.ask(signal("more"));
    yield* again.waitFor("more");
    yield* t.resume("r1", "write");
    expect(signalsOf("r1", "more")).toEqual(["timed_out"]);
    // What was used up is not handed to the wait that is asked for once more.
    const third = yield* t.take("r1");
    yield* third.step("write");
    expect(yield* third.ask(signal("answer"))).toEqual({ state: "waiting" });
  }));

  // @spec INV-WF-013
  it.effect("is woken only by what it was last put down for", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* run.ask(signal("old"));
    yield* run.ask(signal("nudge"));
    yield* run.waitFor("old", "nudge");
    yield* t.send("r1", "nudge", "x");
    const again = yield* t.take("r1");
    yield* again.ask(signal("new"));
    yield* again.waitFor("new");
    yield* t.send("r1", "old", "late");
    expect(t.runRow("r1").status).toBe("sleeping");
  }));

  // @spec INV-WF-013, INV-WF-018
  it.effect("is not woken by a child it does not wait for yet, whose value it finds later", () => Effect.gen(function* () {
    const run = yield* t.begin("r1");
    const part = { kind: "child", name: "part", factoryId: "fac", title: "Part", input: {} } as const;
    yield* run.ask(part);
    yield* run.ask(signal("go"));
    yield* run.waitFor("go");
    const child = yield* t.claim();
    yield* t.attemptOf(child?.id ?? "", 1).finish(ok("made"));
    expect(t.runRow("r1").status).toBe("sleeping");
    yield* t.send("r1", "go", "x");
    expect(yield* (yield* t.take("r1")).ask(part)).toEqual({ state: "ready", outcome: ok("made") });
  }));
});

describe("a run that is done again more than once", () => {
  // @spec INV-WF-041
  it.effect("takes its trial back only once", () => Effect.gen(function* () {
    const trials = () => t.db.raw.prepare(`SELECT trials FROM bandit_arms WHERE id = 'arm-1'`).get()?.["trials"];
    for (const id of ["other", "r1"]) yield* (yield* t.begin(id)).finish();
    expect(trials()).toBe(2);
    yield* t.resume("r1", "write");
    yield* cancelRun.run(t.deps, { runId: "r1" });
    yield* t.resume("r1", "write");
    yield* t.resume("r1", "write");
    expect(trials()).toBe(1);
  }));
});
