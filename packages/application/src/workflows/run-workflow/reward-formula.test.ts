import type { RewardFormula } from "@factorify/sdk/factory-settings";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { cancelRun } from "../../features/runs/run-control";
import { recordRunMetric } from "../../features/run-telemetry/use-cases";
import { resumeRun } from "../../features/runs/use-cases";
import { execute } from "../../platform/testing";
import { failed, later, t, useWorkflowTest } from "./testing";

useWorkflowTest();

const useFormula = (formula: RewardFormula | null) =>
  Effect.sync(() => t.db.raw.prepare(`UPDATE factories SET reward_json = ? WHERE id = 'fac'`).run(formula && JSON.stringify(formula)));
const HALF: RewardFormula = { scoreWeight: 1, metrics: [{ metric: "hold", weight: 1 }] };

const armReward = () => Number(t.arm()["reward_sum"]);
const earned = (runId: string) => t.db.raw.prepare(`SELECT arm_reward FROM factory_runs WHERE id = ?`).get(runId)?.["arm_reward"];
const earnedByAll = () => Number(t.db.raw.prepare(`SELECT COALESCE(SUM(arm_reward), 0) AS total FROM factory_runs WHERE arm_id = 'arm-1'`).get()?.["total"]);

const metric = (runId: string, metricKey: string, value: number, observedAt?: string, lagHours?: number) =>
  recordRunMetric.run(t.deps, {
    runId,
    metricKey,
    value,
    unit: metricKey === "score" ? "score" : "ratio",
    source: "manual",
    ...(observedAt ? { observedAt } : {}),
    ...(lagHours === undefined ? {} : { lagHours }),
  });
/** What a person says of a run once it is over. */
const say = (runId: string, verdict: "good" | "bad" | "note") => execute(t.deps, "annotations.create", { runId, factoryId: "fac", verdict, reviewer: "ann" });
/** The runs that have passed and that nobody has judged. */
const unjudged = () => t.deps.runList.page({ bucket: "unjudged", limit: 10 }).pipe(Effect.map(({ runs }) => runs.map(({ id }) => id)));
const HOUR_MS = 3_600_000;
const hourLater = Effect.sync(() => later(HOUR_MS));
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS).toISOString();
const again = (runId: string) => t.resume(runId, "write");

/** Take up a queued run, and end it with this score; a score below 80 fails it. */
const finish = (runId: string, points: number, meanwhile: Effect.Effect<object, { readonly message: string }> = Effect.succeed({})) =>
  Effect.gen(function* () {
    const run = yield* t.take(runId);
    yield* run.step("write");
    yield* run.judge("judge", points);
    yield* meanwhile;
    return yield* run.finish();
  });
const judged = (runId: string, points: number) => Effect.andThen(t.push(runId), finish(runId, points));

// @spec INV-WF-045
it("corrects a passed run's reward as the metrics of its factory's formula come in, also twice and out of order", () => Effect.runPromise(Effect.gen(function* () {
  yield* useFormula(HALF);
  yield* judged("other", 100);
  yield* judged("r1", 80);
  expect(armReward()).toBeCloseTo(1.8);
  yield* metric("r1", "hold", 0.4, hoursAgo(1));
  expect(earned("r1")).toBeCloseTo(0.6);
  yield* metric("r1", "hold", 0.4, hoursAgo(1));
  expect(armReward()).toBeCloseTo(1.6);
  // Measured earlier, but recorded later.
  yield* metric("r1", "hold", 1, hoursAgo(2));
  expect(armReward()).toBeCloseTo(1.6);
  yield* metric("r1", "score", 100);
  expect(armReward()).toBeCloseTo(1.7);
  yield* metric("r1", "views", 9_000);
  expect(t.arm()).toMatchObject({ trials: 2, successes: 2 });
  expect(armReward()).toBeCloseTo(earnedByAll());
})));

// @spec INV-WF-045
it("counts a metric that came while the run was still going, once it passes", () => Effect.runPromise(Effect.gen(function* () {
  yield* useFormula(HALF);
  yield* t.push("r1");
  expect(yield* finish("r1", 80, metric("r1", "hold", 0.2))).toBe("passed");
  expect(t.arm()).toMatchObject({ trials: 1, successes: 1 });
  expect(armReward()).toBeCloseTo(0.5);
})));

// @spec INV-WF-041, INV-WF-045
it("leaves a failed run at 0 and a cancelled one out, and takes back what a run earned that is done again", () => Effect.runPromise(Effect.gen(function* () {
  yield* useFormula(HALF);
  expect(yield* judged("bad", 30)).toBe("failed");
  yield* metric("bad", "hold", 1);
  yield* metric("bad", "score", 100);
  expect(t.arm()).toEqual({ trials: 1, successes: 0, reward_sum: 0 });

  yield* judged("r1", 80);
  yield* metric("r1", "hold", 0.4);
  yield* again("r1");
  expect(t.arm()).toEqual({ trials: 1, successes: 0, reward_sum: 0 });
  yield* metric("r1", "hold", 0.6);
  expect(armReward()).toBe(0);
  yield* cancelRun.run(t.deps, { runId: "r1" });
  yield* metric("r1", "hold", 0.8);
  expect(t.arm()).toEqual({ trials: 1, successes: 0, reward_sum: 0 });
})));

// @spec INV-WF-045
it("goes by the factory's formula of the moment, and corrects by what the run had earned under another", () => Effect.runPromise(Effect.gen(function* () {
  yield* judged("r1", 80);
  yield* useFormula(HALF);
  // Nothing new is known of the run, so it keeps what it earned.
  expect(armReward()).toBeCloseTo(0.8);
  yield* metric("r1", "hold", 0.2);
  expect(armReward()).toBeCloseTo(0.5);
  yield* useFormula({ scoreWeight: 0, metrics: [{ metric: "hold", weight: 1, hitAt: 0.2 }] });
  yield* judged("r2", 90);
  expect(armReward()).toBeCloseTo(1.4);
  yield* metric("r1", "hold", 0.3);
  expect(armReward()).toBeCloseTo(1.9);
  yield* useFormula(null);
  yield* metric("r1", "hold", 0);
  expect(armReward()).toBeCloseTo(1.9);
  yield* metric("r1", "score", 60);
  expect(armReward()).toBeCloseTo(1.5);
  expect(armReward()).toBeCloseTo(earnedByAll());
})));

// @spec INV-WF-045
it("lets no measurement touch the arm of a factory without a formula, but its score", () => Effect.runPromise(Effect.gen(function* () {
  yield* judged("r1", 80);
  yield* metric("r1", "hold", 0.2);
  expect(earned("r1")).toBeCloseTo(0.8);
  yield* metric("r1", "score", 40);
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.4 });
})));

// @spec INV-WF-045
it("leaves out what was measured of work that was replaced since", () => Effect.runPromise(Effect.gen(function* () {
  yield* useFormula({ scoreWeight: 0, metrics: [{ metric: "hold", weight: 1 }, { metric: "day", weight: 1, afterHours: { from: 20, to: 30 } }] });
  yield* judged("r1", 90);
  yield* hourLater;
  const measuredAt = new Date().toISOString();
  yield* metric("r1", "hold", 0);
  yield* metric("r1", "day", 0.2, undefined, 24);
  expect(armReward()).toBeCloseTo(0.1);
  yield* hourLater;
  yield* again("r1");
  yield* hourLater;
  yield* finish("r1", 100);
  expect(armReward()).toBe(1);
  // An old measurement that comes in late is still about the old work.
  yield* metric("r1", "hold", 0, measuredAt);
  expect(armReward()).toBe(1);
  yield* metric("r1", "day", 0.6, undefined, 24);
  expect(armReward()).toBeCloseTo(0.6);

  // The journal of a closed run is deleted in time. What was replaced must stay known.
  t.db.raw.exec("DELETE FROM workflow_journal");
  yield* metric("r1", "hold", 0, measuredAt);
  expect(armReward()).toBeCloseTo(0.6);
  expect(armReward()).toBeCloseTo(earnedByAll());
})));

// @spec INV-WF-045
it("leaves out what was measured before a reviewer sent the work back", () => Effect.runPromise(Effect.gen(function* () {
  yield* useFormula(HALF);
  yield* t.push("r1");
  const first = yield* t.take("r1");
  yield* first.step("write");
  yield* first.ask({ kind: "review", name: "review" });
  yield* first.waitFor("review");
  yield* metric("r1", "hold", 0);
  yield* hourLater;
  yield* t.deps.workflow.resolveApprovalGate(yield* t.gate("r1", "review"), { decision: "rewind", rewindToStage: "write", reviewer: "ann" });
  yield* finish("r1", 80);
  expect(armReward()).toBeCloseTo(0.8);
  yield* metric("r1", "hold", 0.4);
  expect(armReward()).toBeCloseTo(0.6);
})));

// @spec INV-WF-045
it("still counts what was measured of work that stands when only what failed is tried again", () => Effect.runPromise(Effect.gen(function* () {
  yield* useFormula(HALF);
  yield* t.push("r1");
  const first = yield* t.take("r1");
  yield* first.step("write");
  yield* first.judge("judge", 80);
  yield* first.startStep("announce");
  yield* first.finishStep("announce", failed("no_answer"));
  expect(yield* first.finish(failed("no_answer"))).toBe("failed");
  yield* metric("r1", "hold", 0.4);
  yield* hourLater;
  yield* resumeRun.run(t.deps, { runId: "r1" });
  const second = yield* t.take("r1");
  yield* second.step("announce");
  expect(yield* second.finish()).toBe("passed");
  expect(armReward()).toBeCloseTo(0.6);
})));

// @spec INV-WF-045
it("still counts what was measured of work that stands when only a signal nobody could read is asked for again", () => Effect.runPromise(Effect.gen(function* () {
  yield* useFormula(HALF);
  yield* t.push("r1");
  const first = yield* t.take("r1");
  yield* first.step("write");
  yield* first.judge("judge", 80);
  yield* t.send("r1", "reply", 42);
  yield* first.ask({ kind: "signal", name: "reply" });
  expect(yield* first.finish({ ok: false, error: { signature: "value_unreadable", message: "It is no text", step: "reply" } })).toBe("failed");
  yield* metric("r1", "hold", 0.4);
  yield* hourLater;
  yield* t.resume("r1");
  yield* t.send("r1", "reply", "yes");
  const second = yield* t.take("r1");
  yield* second.ask({ kind: "signal", name: "reply" });
  expect(yield* second.finish()).toBe("passed");
  expect(armReward()).toBeCloseTo(0.6);
})));

// @spec INV-WF-106
it("gives an arm nothing for a run that a person turns down once it is done, until they change their mind", () => Effect.runPromise(Effect.gen(function* () {
  yield* useFormula(HALF);
  yield* judged("other", 100);
  yield* judged("r1", 80);
  yield* say("r1", "bad");
  expect(t.arm()).toEqual({ trials: 2, successes: 2, reward_sum: 1 });
  // Said twice, it costs the arm no more, and neither a remark nor a number brings anything back.
  yield* say("r1", "bad");
  yield* say("r1", "note");
  yield* metric("r1", "hold", 1);
  yield* metric("r1", "score", 90);
  expect([earned("r1"), armReward()]).toEqual([0, 1]);
  yield* say("r1", "good");
  expect(earned("r1")).toBeCloseTo(0.95);
  expect(armReward()).toBeCloseTo(earnedByAll());
})));

// @spec INV-WF-106
it("leaves a run that did not pass at nothing, whatever a person says of it", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("r1", 30)).toBe("failed");
  yield* say("r1", "good");
  expect(t.arm()).toEqual({ trials: 1, successes: 0, reward_sum: 0 });
})));

// @spec INV-WF-106
it("has a run judged anew that does its work again", () => Effect.runPromise(Effect.gen(function* () {
  yield* judged("r1", 80);
  expect(yield* unjudged()).toEqual(["r1"]);
  yield* say("r1", "bad");
  expect(yield* unjudged()).toEqual([]);
  yield* again("r1");
  expect(t.runRow("r1").human_verdict).toBeNull();
  yield* finish("r1", 90);
  expect(yield* unjudged()).toEqual(["r1"]);
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.9 });
})));

// @spec INV-WF-106
it("has a run judged that a reviewer had sent back, once it passes without being asked for again", () => Effect.runPromise(Effect.gen(function* () {
  yield* t.push("r1");
  const first = yield* t.take("r1");
  yield* first.step("write");
  yield* first.ask({ kind: "review", name: "review" });
  yield* first.waitFor("review");
  yield* t.deps.workflow.resolveApprovalGate(yield* t.gate("r1", "review"), { decision: "rewind", rewindToStage: "write", reviewer: "ann" });
  expect(t.runRow("r1").human_verdict).toBe("rewind");
  yield* finish("r1", 80);
  expect(yield* unjudged()).toEqual(["r1"]);
})));

// @spec INV-WF-106
it("keeps the approval of a review that still stands when a run goes on, and no other", () => Effect.runPromise(Effect.gen(function* () {
  yield* t.push("r1");
  const first = yield* t.take("r1");
  yield* first.step("write");
  yield* first.ask({ kind: "review", name: "review" });
  yield* first.waitFor("review");
  yield* t.deps.workflow.resolveApprovalGate(yield* t.gate("r1", "review"), { decision: "approved", reviewer: "ann" });
  const second = yield* t.take("r1");
  yield* second.startStep("announce");
  yield* second.finishStep("announce", failed("no_answer"));
  expect(yield* second.finish(failed("no_answer"))).toBe("failed");
  yield* say("r1", "bad");
  yield* resumeRun.run(t.deps, { runId: "r1" });
  expect(t.runRow("r1").human_verdict).toBe("good");
  const third = yield* t.take("r1");
  yield* third.step("announce");
  expect(yield* third.finish()).toBe("passed");
  expect(yield* unjudged()).toEqual([]);
  yield* again("r1");
  expect(t.runRow("r1").human_verdict).toBeNull();
})));

// @spec INV-WF-041, INV-WF-045, INV-WF-106
it("keeps the arm at the sum of what its runs earned through any order of events", () => Effect.runPromise(Effect.gen(function* () {
  let seed = 7;
  const pick = <A>(options: readonly [A, ...ReadonlyArray<A>]): A => {
    seed = (seed * 48_271) % 2_147_483_647;
    return options[seed % options.length] ?? options[0];
  };
  const status = (runId: string) => t.runRow(runId).status;
  for (let n = 1; n <= 4; n++) yield* judged(`r${n}`, 90);
  for (let turn = 0; turn < 150; turn++) {
    const runId = pick(["r1", "r2", "r3", "r4"]);
    const act = pick(["measure", "measure", "measure", "score", "again", "formula", "say", "say"]);
    if (act === "measure") yield* metric(runId, pick(["hold", "clicks", "views"]), pick([0, 0.3, 0.9, 40, -2, Infinity]), pick([hoursAgo(3), hoursAgo(0.5), "never"]));
    if (act === "score") yield* metric(runId, "score", pick([0, 55, 100]));
    if (act === "say") yield* say(runId, pick(["good", "bad", "note"]));
    if (act === "formula") yield* useFormula(pick([null, HALF, { scoreWeight: 0, metrics: [{ metric: "clicks", weight: 3, fullMarkAt: 2 }, { metric: "hold", weight: 1, hitAt: 0.5 }] }]));
    if (act === "again") {
      yield* hourLater;
      yield* again(runId);
      yield* finish(runId, pick([20, 85, 100]), metric(runId, "hold", pick([0.1, 0.7])));
    }
    expect(["passed", "failed"]).toContain(status(runId));
    expect(armReward()).toBeCloseTo(earnedByAll(), 9);
    expect(t.arm()["trials"]).toBe(4);
  }
})));
