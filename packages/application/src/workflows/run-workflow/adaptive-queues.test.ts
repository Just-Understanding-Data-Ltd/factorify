import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { defaultFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import { stepPace, timeOutExpiredRuns } from "@domains/factory-runs";
import { cancelRun } from "../../features/runs/run-control";
import { createQueue, listQueues } from "../../features/queues/use-cases";
import { failed, later, ok, T0, t, useWorkflowTest, type WorkflowTest } from "./testing";

let live: FactorifyConfig["adaptiveQueues"];

useWorkflowTest(() => {
  live = { ...defaultFactorifyConfig.adaptiveQueues, enabled: true };
  // Read at each decision, as the operator's file is.
  return { ...defaultFactorifyConfig, get adaptiveQueues() { return live; } };
});

const LimitRow = Schema.Struct({
  cwnd: Schema.Number,
  ssthresh: Schema.Number,
  healthy_streak: Schema.Number,
  shrunk_at: Schema.NullOr(Schema.String),
  last_signal: Schema.NullOr(Schema.String),
});
const FailuresRow = Schema.Struct({ status: Schema.String, consecutive_failures: Schema.Number });
const row = () => t.db.raw.prepare(`SELECT * FROM queues WHERE id = 'default'`).get();
const queue = () => Schema.decodeUnknownSync(LimitRow)(row());
/** Whether the queue has paused itself, and how close it is to that. */
const failures = () => Schema.decodeUnknownSync(FailuresRow)(row());
const setLimit = (cwnd: number, ssthresh = cwnd) => t.db.raw.prepare(`UPDATE queues SET cwnd = ?, ssthresh = ? WHERE id = 'default'`).run(cwnd, ssthresh);
const rateLimited = { signature: "provider_rate_limit_claude", message: "Too many requests" };

/** Claim runs until the queue admits no more. */
const takeAll = Effect.gen(function* () {
  const taken: Array<ReturnType<WorkflowTest["attemptOf"]>> = [];
  for (let job = yield* t.claim(); job !== null; job = yield* t.claim()) taken.push(t.attemptOf(job.id, job.attempts));
  return taken;
});
const pushMany = (count: number, prefix = "r") =>
  Effect.forEach(Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`), (id) => t.push(id));
/** As if the workers of every running run had kept renewing their leases. */
const keepLeases = () => t.db.raw.exec(`UPDATE factory_runs SET lease_expires_at = '2099-01-01T00:00:00.000Z' WHERE status = 'running'`);
/** Finish a run whose one step took `durationMs`. */
const oneStep = (runId: string, durationMs: number, factoryId = "fac") =>
  Effect.gen(function* () {
    yield* t.push(runId, factoryId);
    const run = yield* t.take(runId);
    yield* run.startStep("write");
    yield* run.finishStep("write", ok(), { durationMs });
    return run;
  });

// @spec INV-DISPATCH-033
it("changes nothing while the switch is off: a queue takes its maximum and its row stays as it was", () => Effect.runPromise(Effect.gen(function* () {
  live = { ...live, enabled: false };
  setLimit(6, 2);
  yield* createQueue.run(t.deps, { id: "default", maxConcurrency: 3 });
  yield* createQueue.run(t.deps, { id: "default", maxConcurrency: 8 });
  const before = queue();
  expect(before).toMatchObject({ cwnd: 6, ssthresh: 2 });
  yield* pushMany(12);
  const runs = yield* takeAll;
  expect(runs).toHaveLength(8);
  yield* runs[0]?.finish() ?? Effect.void;
  yield* runs[1]?.retry("write", rateLimited) ?? Effect.void;
  yield* runs[2]?.finish(failed("command_timeout")) ?? Effect.void;
  expect(queue()).toEqual(before);
  expect(yield* takeAll).toHaveLength(3);
  expect((yield* listQueues.run(t.deps, {})).queues).toMatchObject([{ id: "default", running: 8, limit: 8, adapting: false }]);
})));

it("starts at one run and takes one more with every good run while it is full, up to the maximum", () => Effect.runPromise(Effect.gen(function* () {
  yield* pushMany(40);
  const running = [...(yield* takeAll)];
  const atOnce = [running.length];
  for (let done = 0; done < 9; done += 1) {
    yield* running.shift()?.finish() ?? Effect.void;
    running.push(...(yield* takeAll));
    atOnce.push(running.length);
  }
  expect(atOnce).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 8, 8]);
})));

it("lets the maximum through at once when it is turned off, and goes by the limit when it is turned on", () => Effect.runPromise(Effect.gen(function* () {
  setLimit(2);
  yield* pushMany(12);
  expect(yield* takeAll).toHaveLength(2);
  live = { ...live, enabled: false };
  const runs = yield* takeAll;
  expect(runs).toHaveLength(6);
  live = { ...live, enabled: true };
  yield* runs[0]?.finish(failed("answer_does_not_fit")) ?? Effect.void;
  expect(yield* t.claim()).toBeNull();
})));

it("shrinks when a run met a rate limit, says so in an event, and tells the queues list", () => Effect.runPromise(Effect.gen(function* () {
  setLimit(4);
  yield* pushMany(6);
  const [first] = yield* takeAll;
  if (!first) return expect.unreachable("a run should have been claimed");
  expect(yield* first.retry("write", rateLimited)).toBe("queued");
  expect(queue()).toMatchObject({ cwnd: 2, ssthresh: 2, last_signal: "rate_limit", shrunk_at: new Date(T0).toISOString() });
  expect(t.eventsOf(first.runId, "queue_limit_changed")).toEqual([{ stageId: null, from: 4, to: 2, signal: "rate_limit" }]);
  expect(yield* t.claim()).toBeNull();
  expect((yield* listQueues.run(t.deps, {})).queues).toMatchObject([{ running: 3, limit: 2, adapting: true, last_signal: "rate_limit" }]);
})));

// @spec INV-DISPATCH-034
it("shrinks once for a burst of runs that started before it, however long after the cooldown they fail", () => Effect.runPromise(Effect.gen(function* () {
  setLimit(8);
  yield* pushMany(8);
  const runs = yield* takeAll;
  expect(runs).toHaveLength(8);
  keepLeases();
  for (const run of runs) {
    later(45_000);
    yield* run.retry("write", rateLimited);
  }
  expect(queue().cwnd).toBe(4);
  later(600_000);
  const [next] = yield* takeAll;
  yield* next?.retry("write", rateLimited) ?? Effect.void;
  expect(queue().cwnd).toBe(2);
})));

// The end of the cooldown was saved, and the time of the last shrink worked out from it with the present setting.
it("goes by the present cooldown_sec, also for a limit that came down before it changed", () => Effect.runPromise(Effect.gen(function* () {
  setLimit(8);
  yield* pushMany(8);
  const [first, second] = yield* takeAll;
  keepLeases();
  later(10_000);
  yield* first?.retry("write", rateLimited) ?? Effect.void;
  live = { ...live, cooldownSec: 600 };
  later(601_000);
  // Claimed before the limit came down, so it is part of the same burst.
  yield* second?.retry("write", rateLimited) ?? Effect.void;
  expect(queue().cwnd).toBe(4);
  t.db.raw.exec(`UPDATE factory_runs SET status = 'cancelled'`);

  yield* t.push("fresh");
  yield* (yield* t.take("fresh")).finish(failed(rateLimited.signature));
  expect(queue().cwnd).toBe(2);
  live = { ...live, cooldownSec: 60 };
  later(61_000);
  yield* t.push("next");
  yield* (yield* t.take("next")).finish(failed(rateLimited.signature));
  expect(queue().cwnd).toBe(1);

  live = { ...live, cooldownSec: 1, growAfterRuns: 1 };
  later(2_000);
  yield* t.push("good");
  yield* (yield* t.take("good")).finish();
  expect(queue().cwnd).toBe(2);
})));

/** Fail the child run of a new parent, by `end`, and then the parent with what its child failed with. */
const failThroughChild = <A, E>(parentId: string, end: (child: ReturnType<WorkflowTest["attemptOf"]>) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    yield* t.push(parentId);
    const parent = yield* t.take(parentId);
    yield* parent.ask({ kind: "child", name: "part", factoryId: "fac", title: "part", input: {} });
    yield* parent.waitFor("part");
    const job = yield* t.claim();
    if (!job) return yield* Effect.die("the child run should have been claimed");
    yield* end(t.attemptOf(job.id, job.attempts));
    const { cwnd } = queue();
    later(100_000);
    const again = yield* t.take(parentId);
    const [answer] = (yield* again.open()).finished;
    if (!answer || answer.outcome.ok) return yield* Effect.die("the child run should have failed");
    return { parent: again, outcome: answer.outcome, cwnd };
  });

// @spec INV-DISPATCH-035
it("shrinks for a child run's failure once: its parent, which fails with it, met nothing itself", () => Effect.runPromise(Effect.gen(function* () {
  setLimit(8);
  const limited = yield* failThroughChild("p1", (child) => child.finish(failed(rateLimited.signature, rateLimited.message)));
  expect(limited).toMatchObject({ cwnd: 4, outcome: { error: rateLimited } });
  yield* limited.parent.finish(limited.outcome);
  expect(queue().cwnd).toBe(4);

  // A child that took longer than it may says nothing about the outside, and neither does its parent.
  const late = yield* failThroughChild("p2", ({ runId }) =>
    Effect.sync(() => t.db.raw.prepare(`UPDATE factory_runs SET execution_timeout_sec = 1 WHERE id = ?`).run(runId)).pipe(
      Effect.andThen(Effect.suspend(() => {
        later(5_000);
        return timeOutExpiredRuns(t.db.orm, { now: new Date(), batchSize: 10 });
      })),
    ));
  expect(late).toMatchObject({ cwnd: 4, outcome: { error: { signature: "child_timed_out" } } });
  yield* late.parent.finish(late.outcome);
  expect(queue().cwnd).toBe(4);

  // A parent that got over it, and whose own step then met the same limit, does count.
  for (const [parentId, again] of [["p3", true], ["p4", false]] as const) {
    setLimit(8);
    const { parent } = yield* failThroughChild(parentId, (child) => child.finish(failed(rateLimited.signature)));
    expect(queue().cwnd).toBe(4);
    yield* parent.startStep("write");
    if (!again) yield* parent.finishStep("write", failed(rateLimited.signature));
    yield* again ? parent.retry("write", rateLimited) : parent.finish(failed(rateLimited.signature));
    expect(queue().cwnd).toBe(2);
    t.db.raw.exec(`UPDATE factory_runs SET status = 'cancelled' WHERE status = 'queued'`);
    t.db.raw.exec(`UPDATE queues SET consecutive_failures = 0`);
    later(100_000);
  }
})));

// @spec INV-DISPATCH-035
it("adjusts at most once for an attempt, even when its end is reported twice", () => Effect.runPromise(Effect.gen(function* () {
  live = { ...live, cooldownSec: 0 };
  setLimit(1, 8);
  yield* pushMany(2);
  const good = yield* t.take("r1");
  yield* good.finish();
  const grown = queue();
  expect(grown.cwnd).toBe(2);
  expect(yield* t.code(good.finish())).toBe("conflict");
  expect(queue()).toEqual(grown);

  later(1_000);
  const bad = yield* t.take("r2");
  yield* bad.finish(failed("command_timeout"));
  const shrunk = queue();
  expect(shrunk.cwnd).toBe(1);
  later(1_000);
  expect(yield* t.code(bad.finish(failed("command_timeout")))).toBe("conflict");
  expect(queue()).toEqual(shrunk);
})));

it("is left alone by failures of the work, refused spend, cancellations, waits and hand-ons", () => Effect.runPromise(Effect.gen(function* () {
  setLimit(1, 8);
  const before = queue();
  const next = (runId: string) => t.push(runId).pipe(Effect.andThen(t.take(runId)));
  yield* (yield* next("bad")).finish(failed("answer_does_not_fit", "It quotes: 429 Too Many Requests"));
  yield* (yield* next("spend")).finish(failed("spend_refused:rate_limit"));
  const low = yield* next("low");
  yield* low.judge("judge", 10);
  expect(yield* low.finish()).toBe("failed");
  const cancelled = yield* next("cancelled");
  yield* cancelRun.run(t.deps, { runId: "cancelled" });
  yield* cancelled.retry("write", rateLimited);
  const waits = yield* next("waits");
  yield* waits.ask({ kind: "signal", name: "reply" });
  yield* waits.waitFor("reply");
  yield* (yield* next("moves")).elsewhere("draw", ["gpu"]);
  expect(queue()).toEqual(before);
})));

it("does not look at how long steps take unless it is asked to: work may be short and long", () => Effect.runPromise(Effect.gen(function* () {
  setLimit(8);
  for (let n = 1; n <= 5; n += 1) yield* (yield* oneStep(`short${n}`, 10_000)).finish();
  yield* (yield* oneStep("long", 90_000)).finish();
  expect(queue()).toMatchObject({ cwnd: 8, last_signal: null });
})));

it("counts steps that took far longer than they usually do as a signal, also when the run then waits for a review", () => Effect.runPromise(Effect.gen(function* () {
  live = { ...live, slowStepFactor: 3 };
  setLimit(8);
  for (let n = 1; n <= 5; n += 1) yield* (yield* oneStep(`old${n}`, 10_000)).finish();
  expect(queue()).toMatchObject({ cwnd: 8, last_signal: null });
  yield* (yield* oneStep("fine", 25_000)).finish();
  expect(queue().last_signal).toBeNull();

  yield* (yield* oneStep("slow", 40_000)).finish();
  expect(queue()).toMatchObject({ cwnd: 4, last_signal: "slow" });
  later(100_000);
  const reviewed = yield* oneStep("reviewed", 40_000);
  yield* reviewed.ask({ kind: "review", name: "approve" });
  expect(yield* reviewed.waitFor("approve")).toBe("waiting-human-review");
  expect(queue()).toMatchObject({ cwnd: 2, last_signal: "slow" });

  live = { ...live, slowStepFactor: 0 };
  later(100_000);
  yield* (yield* oneStep("ignored", 40_000)).finish();
  expect(queue().cwnd).toBe(2);
})));

it("compares only with enough earlier runs of the same factory, and never the attempt as a whole", () => Effect.runPromise(Effect.gen(function* () {
  for (let n = 1; n <= 4; n += 1) yield* (yield* oneStep(`old${n}`, 10_000)).finish();
  for (let n = 1; n <= 9; n += 1) yield* (yield* oneStep(`other${n}`, 10, "auto")).finish();
  const pace = (runId: string, attempt = 1) => stepPace(t.db.orm, { runId, attempt, factoryId: "fac", armId: String(t.db.raw.prepare(`SELECT arm_id FROM factory_runs WHERE id = ?`).get(runId)?.["arm_id"]) });
  const run = yield* oneStep("now", 40_000);
  expect(pace("now")).toEqual({ tookMs: 0, usualMs: 0 });
  yield* (yield* oneStep("old5", 20_000)).finish();
  expect(pace("now")).toEqual({ tookMs: 40_000, usualMs: 10_000 });
  // The step was another attempt's: this one had only what came after it.
  expect(pace("now", 2)).toEqual({ tookMs: 0, usualMs: 0 });
  yield* run.finish();
})));

// @spec INV-DISPATCH-032
it("keeps the limit within a maximum that is changed, and looks for the new room fast", () => Effect.runPromise(Effect.gen(function* () {
  setLimit(8, 2);
  yield* createQueue.run(t.deps, { id: "default", maxConcurrency: 3 });
  yield* pushMany(12);
  const runs = [...(yield* takeAll)];
  expect(runs).toHaveLength(3);
  yield* createQueue.run(t.deps, { id: "default", maxConcurrency: 10 });
  runs.push(...(yield* takeAll));
  expect(runs).toHaveLength(8);
  // Nothing has been too much yet, so every good run while it is full makes room for one more.
  yield* runs[0]?.finish() ?? Effect.void;
  expect(queue().cwnd).toBe(9);
})));

// @spec INV-DISPATCH-032, INV-DISPATCH-037
it("runs one at a time while the queue fails the same way, under the least it is set to, and leaves that limit alone", () => Effect.runPromise(Effect.gen(function* () {
  t.db.raw.exec(`UPDATE queues SET min_concurrency = 2`);
  setLimit(2);
  yield* pushMany(8);
  for (let n = 0; n < 3; n += 1) yield* (yield* t.take(`r${n + 1}`)).finish(failed("answer_does_not_fit"));
  const alone = yield* takeAll;
  expect(alone).toHaveLength(1);
  expect(queue().cwnd).toBe(2);
  yield* alone[0]?.finish() ?? Effect.void;
  expect((yield* takeAll).length).toBeGreaterThanOrEqual(2);
})));

// @spec INV-DISPATCH-036
it("does not count a burst that it can answer by running less at once", () => Effect.runPromise(Effect.gen(function* () {
  setLimit(8);
  yield* pushMany(8);
  const runs = yield* takeAll;
  yield* runs[0]?.retry("write", { signature: "renderer_crashed", message: "" }) ?? Effect.void;
  expect(failures().consecutive_failures).toBe(1);
  for (const run of runs.slice(1, 6)) expect(yield* run.retry("write", rateLimited)).toBe("queued");
  // Neither counted nor taken for the end of the other failure.
  expect(failures()).toEqual({ status: "active", consecutive_failures: 1 });
  expect(queue().cwnd).toBe(4);
  for (const run of runs.slice(6)) yield* run.retry("write", { signature: "renderer_crashed", message: "" });
  expect(failures()).toEqual({ status: "active", consecutive_failures: 3 });
})));

// @spec INV-DISPATCH-036
it("counts runs that fail for good, whatever they failed with", () => Effect.runPromise(Effect.gen(function* () {
  setLimit(8);
  yield* pushMany(3);
  for (const run of yield* takeAll) yield* run.finish(failed("command_timeout"));
  expect(failures().consecutive_failures).toBe(3);
  expect(queue().cwnd).toBe(4);
})));

// @spec INV-DISPATCH-033, INV-DISPATCH-037
it("counts a burst of rate limits while the switch is off, and then runs one at a time", () => Effect.runPromise(Effect.gen(function* () {
  live = { ...live, enabled: false };
  const before = queue();
  yield* pushMany(3);
  for (const run of yield* takeAll) yield* run.retry("write", rateLimited);
  expect(failures()).toEqual({ status: "active", consecutive_failures: 3 });
  yield* pushMany(3, "next");
  expect(yield* takeAll).toHaveLength(1);
  expect(queue()).toEqual(before);
})));
