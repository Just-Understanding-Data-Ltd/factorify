import { chooseArm } from "@domains/bandit-arms";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { createAnnotation } from "../../features/annotations/use-cases";
import { cancelRun } from "../../features/runs/run-control";
import { recordRunMetric } from "../../features/run-telemetry/use-cases";
import { failed, ok, t, useWorkflowTest } from "./testing";

useWorkflowTest();

const score = (runId: string, value: number) =>
  recordRunMetric.run(t.deps, { runId, metricKey: "score", value, unit: "score", source: "manual" });

/** Push a run that writes and is judged, and finish it. */
const judged = (runId: string, points: number) =>
  Effect.gen(function* () {
    yield* t.push(runId);
    const run = yield* t.take(runId);
    yield* run.step("write");
    yield* run.judge("judge", points);
    return yield* run.finish();
  });

// @spec INV-WF-041
it("counts a run once for its arm, by how it last ended", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("r1", 90)).toBe("passed");
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.9 });
  // While it is done again it is no trial yet: it counts as one of the arm's runs in flight.
  yield* t.resume("r1", "write");
  expect(t.arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0 });
  const again = yield* t.take("r1");
  yield* again.step("write");
  yield* again.judge("judge", 100);
  expect(yield* again.finish()).toBe("passed");
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 1 });

  yield* t.resume("r1", "write");
  yield* cancelRun.run(t.deps, { runId: "r1" });
  expect(t.arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0 });
})));

/** Push a run, for an arm when one is named, and bring it to its review. */
const atReview = Effect.fnUntraced(function* (runId: string, armId?: string) {
  yield* t.deps.queueAndon.pushBatch("default", { factoryId: "fac", ...(armId === undefined ? {} : { armId }), items: [{ runId, title: runId, payloadJson: "{}" }] });
  const run = yield* t.take(runId);
  yield* run.step("write");
  yield* run.judge("judge", 95);
  yield* run.ask({ kind: "review", name: "approve" });
  yield* run.waitFor("approve");
});
const say = (runId: string, verdict: "good" | "bad") => createAnnotation.run(t.deps, { runId, factoryId: "fac", reviewer: "ann", verdict });

// @spec INV-WF-041
it("counts a run that a person rejects at its review as one that earned nothing, once, however they say it", () => Effect.runPromise(Effect.gen(function* () {
  yield* atReview("r1");
  expect(t.arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0 });
  yield* t.decide("r1", "approve", "rejected");
  expect(t.arm()).toEqual({ trials: 1, successes: 0, reward_sum: 0 });
  yield* atReview("r2", "one");
  yield* t.send("r2", "human_approval:approve", { decision: "rejected", reviewer: "ann" });
  expect(t.runRow("r2").status).toBe("rejected");
  expect(t.arm()).toEqual({ trials: 2, successes: 0, reward_sum: 0 });
  // The next choice of an arm goes by both, and counts neither twice toward the arm's share of the runs.
  expect(chooseArm(t.db.orm, "fac", { isOn: false, multiplierOf: () => 1 })?.arm).toMatchObject({ alpha: 1, beta: 3, windowPosts: 2 });

  // Nothing that is said or measured afterwards counts it again, or gives it a reward.
  yield* say("r1", "bad");
  yield* say("r1", "good");
  yield* score("r1", 100);
  expect(t.arm()).toEqual({ trials: 2, successes: 0, reward_sum: 0 });

  // No other arm is told of it, and a run whose arm has no row may be rejected as well.
  yield* atReview("r3", "default");
  yield* t.decide("r3", "approve", "rejected");
  expect(t.arm()).toEqual({ trials: 2, successes: 0, reward_sum: 0 });
})));

// @spec INV-WF-041
it("takes the trial of a rejected run back when it is resumed, and an approval or a rewind is none", () => Effect.runPromise(Effect.gen(function* () {
  yield* atReview("r1");
  yield* t.decide("r1", "approve", "rejected");
  yield* t.resume("r1", "write");
  expect(t.arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0 });

  const again = yield* t.take("r1");
  yield* again.step("write");
  yield* again.judge("judge", 95);
  yield* again.ask({ kind: "review", name: "approve" });
  yield* again.waitFor("approve");
  yield* t.decide("r1", "approve", "rewind", { rewindToStage: "judge" });
  const third = yield* t.take("r1");
  yield* third.judge("judge", 90);
  yield* third.ask({ kind: "review", name: "approve" });
  yield* third.waitFor("approve");
  yield* t.decide("r1", "approve", "approved");
  expect(t.arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0 });
  yield* (yield* t.take("r1")).finish();
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.9 });
  yield* say("r1", "bad");
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0 });
})));

// @spec INV-WF-041
it("takes a failed trial back when the run is resumed, and one that was no trial takes nothing", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("other", 80)).toBe("passed");
  expect(yield* judged("r1", 40)).toBe("failed");
  expect(t.arm()).toEqual({ trials: 2, successes: 1, reward_sum: 0.8 });
  yield* t.resume("r1", "write");
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.8 });
  const again = yield* t.take("r1");
  // A worker that stops is not the arm's doing.
  yield* again.step("write");
  expect(yield* again.finish(failed("worker_shutdown"))).toBe("failed");
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.8 });
  yield* t.resume("r1");
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.8 });
})));

// @spec INV-WF-041
it("never takes back more than an arm still has after its trials were decayed", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("r1", 90)).toBe("passed");
  yield* t.deps.arms.decay({ decayFactor: 0.5 });
  yield* t.resume("r1", "write");
  expect(t.arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0 });
})));

// @spec INV-WF-037, INV-WF-041
it("corrects the reward of a run scored later only if it passed, and keeps it within what its arm can have earned", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("r1", 40)).toBe("failed");
  yield* score("r1", 100);
  expect(t.arm()).toEqual({ trials: 1, successes: 0, reward_sum: 0 });

  expect(yield* judged("r2", 100)).toBe("passed");
  expect(yield* judged("r3", 80)).toBe("passed");
  yield* t.deps.arms.decay({ decayFactor: 0.5 });
  yield* t.deps.arms.decay({ decayFactor: 0.5 });
  expect(t.arm()["trials"]).toBe(1);
  yield* score("r2", 0);
  expect(t.arm()["reward_sum"]).toBe(0);
  yield* score("r2", 100);
  yield* score("r3", 100);
  expect(t.arm()["reward_sum"]).toBe(1);
})));

// @spec INV-WF-042
it("forgets a score with the work it judged, so the arm is not rewarded for it", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("r1", 90)).toBe("passed");
  yield* score("r1", 30);
  expect(t.arm()["reward_sum"]).toBeCloseTo(0.3);
  yield* t.resume("r1", "write");
  expect(t.runRow("r1")).toMatchObject({ rubric_score: null, blocker_count: 0 });
  const again = yield* t.take("r1");
  yield* again.step("write");
  expect(yield* again.finish()).toBe("passed");
  expect(t.runRow("r1").rubric_score).toBeNull();
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 1 });
})));

// @spec INV-WF-042
it("goes back to the verdict that still stands when a later one is forgotten, also when a reviewer sends the run back", () => Effect.runPromise(Effect.gen(function* () {
  yield* t.push("r1");
  const run = yield* t.take("r1");
  yield* run.step("outline");
  yield* run.judge("judge-outline", 84, 1);
  yield* run.step("write");
  yield* run.judge("judge-text", 95);
  yield* run.ask({ kind: "review", name: "approve", rewindTo: "write" });
  yield* run.waitFor("approve");
  yield* t.deps.workflow.resolveApprovalGate(yield* t.gate("r1", "approve"), { decision: "rewind", reviewer: "ann" });
  expect(t.runRow("r1")).toMatchObject({ rubric_score: 84, blocker_count: 1 });
})));

// @spec INV-WF-037, INV-WF-041
it("keeps a person's later score when a run is resumed without doing anything again", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("r1", 90)).toBe("passed");
  yield* score("r1", 40);
  yield* t.resume("r1");
  expect(yield* (yield* t.take("r1")).finish(ok("done"))).toBe("passed");
  expect(t.runRow("r1").rubric_score).toBe(40);
  expect(t.arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.4 });
})));
