import { Effect } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cancelRun } from "../use-cases/run-control";
import { recordRunMetric } from "../use-cases/run-telemetry";
import { resumeRun } from "../use-cases/runs";
import { failed, ok, openWorkflowTest, T0, type WorkflowTest } from "./testing";

let t: WorkflowTest;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  t = await Effect.runPromise(openWorkflowTest());
});

afterEach(() => {
  t.close();
  vi.useRealTimers();
});

const arm = () => ({ ...t.db.raw.prepare(`SELECT trials, successes, reward_sum FROM bandit_arms WHERE id = 'arm-1'`).get() });
const resume = (runId: string, fromStage?: string) => resumeRun.run(t.deps, { runId, ...(fromStage ? { fromStage } : {}) });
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
  expect(arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.9 });
  // While it is done again it is no trial yet: it counts as one of the arm's runs in flight.
  yield* resume("r1", "write");
  expect(arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0 });
  const again = yield* t.take("r1");
  yield* again.step("write");
  yield* again.judge("judge", 100);
  expect(yield* again.finish()).toBe("passed");
  expect(arm()).toEqual({ trials: 1, successes: 1, reward_sum: 1 });

  yield* resume("r1", "write");
  yield* cancelRun.run(t.deps, { runId: "r1" });
  expect(arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0 });
})));

// @spec INV-WF-041
it("takes a failed trial back when the run is resumed, and one that was no trial takes nothing", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("other", 80)).toBe("passed");
  expect(yield* judged("r1", 40)).toBe("failed");
  expect(arm()).toEqual({ trials: 2, successes: 1, reward_sum: 0.8 });
  yield* resume("r1", "write");
  expect(arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.8 });
  const again = yield* t.take("r1");
  // A worker that stops is not the arm's doing.
  yield* again.step("write");
  expect(yield* again.finish(failed("worker_shutdown"))).toBe("failed");
  expect(arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.8 });
  yield* resume("r1");
  expect(arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.8 });
})));

// @spec INV-WF-041
it("never takes back more than an arm still has after its trials were decayed", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("r1", 90)).toBe("passed");
  yield* t.deps.telRepo.applyBanditDriftDecay({ decayFactor: 0.5 });
  yield* resume("r1", "write");
  expect(arm()).toEqual({ trials: 0, successes: 0, reward_sum: 0 });
})));

// @spec INV-WF-037, INV-WF-041
it("corrects the reward of a run scored later only if it passed, and keeps it within what its arm can have earned", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("r1", 40)).toBe("failed");
  yield* score("r1", 100);
  expect(arm()).toEqual({ trials: 1, successes: 0, reward_sum: 0 });

  expect(yield* judged("r2", 100)).toBe("passed");
  expect(yield* judged("r3", 80)).toBe("passed");
  yield* t.deps.telRepo.applyBanditDriftDecay({ decayFactor: 0.5 });
  yield* t.deps.telRepo.applyBanditDriftDecay({ decayFactor: 0.5 });
  expect(arm()["trials"]).toBe(1);
  yield* score("r2", 0);
  expect(arm()["reward_sum"]).toBe(0);
  yield* score("r2", 100);
  yield* score("r3", 100);
  expect(arm()["reward_sum"]).toBe(1);
})));

// @spec INV-WF-042
it("forgets a score with the work it judged, so the arm is not rewarded for it", () => Effect.runPromise(Effect.gen(function* () {
  expect(yield* judged("r1", 90)).toBe("passed");
  yield* score("r1", 30);
  expect(arm()["reward_sum"]).toBeCloseTo(0.3);
  yield* resume("r1", "write");
  expect(t.runRow("r1")).toMatchObject({ rubric_score: null, blocker_count: 0 });
  const again = yield* t.take("r1");
  yield* again.step("write");
  expect(yield* again.finish()).toBe("passed");
  expect(t.runRow("r1").rubric_score).toBeNull();
  expect(arm()).toEqual({ trials: 1, successes: 1, reward_sum: 1 });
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
  yield* resume("r1");
  expect(yield* (yield* t.take("r1")).finish(ok("done"))).toBe("passed");
  expect(t.runRow("r1").rubric_score).toBe(40);
  expect(arm()).toEqual({ trials: 1, successes: 1, reward_sum: 0.4 });
})));
