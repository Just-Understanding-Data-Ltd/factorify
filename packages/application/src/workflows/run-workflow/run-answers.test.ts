/** What a run keeps of who answered its agents, and that a run in which somebody else did counts for an arm of its own. */
import { runAnswers } from "@domains/factory-runs";
import { expect, it } from "@effect/vitest";
import type { AskedAgent } from "@factorify/sdk/protocol";
import { Effect, Schema } from "effect";
import { setBanditArmStatus } from "../../features/bandits/use-cases";
import { getRun, getRunHierarchy } from "../../features/runs/use-cases";
import { runMigrations } from "../../platform/db/migrations";
import { failed, ok, t, useWorkflowTest } from "./testing";

useWorkflowTest();

const opus = { instanceId: "claude", model: "opus" };
const gemini = { instanceId: "agy", model: "gemini" };
const because = "provider_rate_limit_claude";
const byFallback: ReadonlyArray<AskedAgent> = [
  { agent: "critic", ...opus, failedWith: because },
  { agent: "critic", ...gemini, standsInFor: { ...opus, because } },
];
const answers = (runId: string) => runAnswers(String(t.db.raw.prepare("SELECT answered_by_json AS it FROM factory_runs WHERE id = ?").get(runId)?.["it"] ?? null));
const reward = (runId: string) => t.db.raw.prepare("SELECT arm_reward FROM factory_runs WHERE id = ?").get(runId)?.["arm_reward"];

/** A run whose step "write" asked these agents. */
const wrote = (runId: string, agents: ReadonlyArray<AskedAgent>) =>
  Effect.gen(function* () {
    yield* t.push(runId);
    const run = yield* t.take(runId);
    yield* run.startStep("write");
    yield* run.finishStep("write", ok("text"), { agents });
    return run;
  });

// @spec INV-WF-166
it.effect("keeps with a run who was to answer, who did, and why it was somebody else", () => Effect.gen(function* () {
  const run = yield* wrote("r1", [{ agent: "writer", ...opus }, ...byFallback]);
  yield* run.startStep("polish");
  yield* run.finishStep("polish", ok("text"), { agents: [{ agent: "writer", ...opus, tools: ["look"] }] });
  yield* run.step("no-agent");
  expect(answers("r1")).toEqual([
    { agent: "writer", requested: opus, used: opus, fellBack: false, questions: 2 },
    { agent: "critic", requested: opus, used: gemini, fellBack: true, because, questions: 1 },
  ]);
  const read = yield* getRun.run(t.deps, { runId: "r1" });
  expect(read.answers).toEqual(answers("r1"));
  expect((yield* getRunHierarchy.run(t.deps, { runId: "r1", eventLimit: 10, withoutTranscript: true })).answers).toEqual(read.answers);
}));

// @spec INV-WF-170
it.effect("tells whoever reads a run which models it was set up with, by a schema", () => Effect.gen(function* () {
  t.db.raw.prepare("UPDATE factories SET agents_json = ? WHERE id = 'fac'").run(JSON.stringify([{ name: "critic", ...opus, fallbacks: [gemini] }]));
  yield* t.push("r1");
  const agents = [{ agent: "critic", ...opus, fallbacks: [gemini] }];
  expect((yield* getRun.run(t.deps, { runId: "r1" })).agents).toEqual(agents);
  expect((yield* getRunHierarchy.run(t.deps, { runId: "r1", eventLimit: 10, withoutTranscript: true })).agents).toEqual(agents);
}));

// @spec INV-WF-166
it.effect("says nothing of a run that asked no agent, and forgets what was done again", () => Effect.gen(function* () {
  const none = yield* t.begin("r1");
  yield* none.finish();
  expect(answers("r1")).toEqual([]);

  const run = yield* wrote("r2", byFallback);
  yield* run.finish();
  yield* t.resume("r2", "write");
  expect(answers("r2")).toEqual([]);
}));

const armsBesides = () =>
  t.db.raw.prepare("SELECT slug, status, parent_arm_id, optimizer, trials, successes, reward_sum, total_cost_millicents AS cost FROM bandit_arms WHERE id <> 'arm-1' ORDER BY slug").all().map((row) => ({ ...row }));
const EXTRA = { slug: "one+agy/gemini", status: "candidate", parent_arm_id: "arm-1", optimizer: "fallback" };
const countedFor = (runId: string) =>
  t.db.raw.prepare("SELECT r.arm_id AS chosen, a.slug AS counted FROM factory_runs r LEFT JOIN bandit_arms a ON a.id = r.counted_arm_id WHERE r.id = ?").get(runId);

// @spec INV-WF-167
it.effect("counts a run in which a fallback answered for an arm of its own, however it ends, and leaves the chosen one as it was", () => Effect.gen(function* () {
  yield* (yield* wrote("own", [{ agent: "writer", ...opus }])).finish();
  expect(t.arm()).toMatchObject({ trials: 1, successes: 1 });
  expect(armsBesides()).toEqual([]);

  yield* (yield* wrote("passes", byFallback)).finish();
  yield* (yield* wrote("fails", byFallback)).finish(failed("too_short"));
  const run = yield* wrote("turned-down", byFallback);
  yield* run.ask({ kind: "review", name: "review" });
  yield* run.waitFor("review");
  yield* t.decide("turned-down", "review", "rejected");
  expect(t.arm()).toMatchObject({ trials: 1, successes: 1, reward_sum: 1 });
  expect(armsBesides()).toEqual([{ ...EXTRA, trials: 3, successes: 1, reward_sum: 1, cost: 0 }]);
  expect(countedFor("passes")).toEqual({ chosen: "arm-1", counted: EXTRA.slug });
  // Also when the control plane starts again, and gives runs from before a reward what they had earned.
  yield* runMigrations(t.db);
  expect(["own", "passes", "fails", "turned-down"].map(reward)).toEqual([1, 1, 0, 0]);
}));

// @spec INV-WF-167
it.effect("gives no run the arm of a fallback by itself, until a person makes it active", () => Effect.gen(function* () {
  yield* (yield* wrote("first", byFallback)).finish();
  const { id } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(t.db.raw.prepare("SELECT id FROM bandit_arms WHERE slug = ?").get(EXTRA.slug));
  const chosen = (runId: string) => t.push(runId).pipe(Effect.map(() => countedFor(runId)?.["chosen"]));
  expect(new Set(yield* Effect.forEach(["r1", "r2", "r3", "r4"], chosen))).toEqual(new Set(["arm-1"]));
  yield* setBanditArmStatus.run(t.deps, { armId: id, status: "active" });
  expect(yield* chosen("r5")).toBe(id);
}));

// @spec INV-WF-167
it.effect("has the money of a run go with it to the arm that it counts for, and back when the work is done again without a fallback", () => Effect.gen(function* () {
  const cost = () => Number(t.db.raw.prepare("SELECT total_cost_millicents AS it FROM bandit_arms WHERE id = 'arm-1'").get()?.["it"]);
  yield* t.push("r1");
  const run = yield* t.take("r1");
  yield* run.startStep("write");
  yield* run.finishStep("write", ok("text"), { agents: [{ agent: "writer", ...opus }], costMillicents: 300 });
  expect(cost()).toBe(300);
  yield* run.startStep("judge");
  yield* run.finishStep("judge", ok("fine"), { agents: byFallback, costMillicents: 50 });
  yield* run.finish();
  expect(cost()).toBe(0);
  expect(armsBesides()).toEqual([{ ...EXTRA, trials: 1, successes: 1, reward_sum: 1, cost: 350 }]);

  yield* t.resume("r1", "judge");
  expect(cost()).toBe(350);
  expect(armsBesides()).toEqual([{ ...EXTRA, trials: 0, successes: 0, reward_sum: 0, cost: 0 }]);
  expect(countedFor("r1")).toEqual({ chosen: "arm-1", counted: null });
  const again = yield* t.take("r1");
  yield* again.startStep("judge");
  yield* again.finishStep("judge", ok("fine"), { agents: [{ agent: "critic", ...opus }] });
  yield* again.finish();
  expect(t.arm()).toMatchObject({ trials: 1, successes: 1 });
}));

// @spec INV-WF-167
it.effect("counts for no arm what a fallback made in a run that had none", () => Effect.gen(function* () {
  yield* t.push("r1", "auto");
  const run = yield* t.take("r1");
  yield* run.startStep("write");
  yield* run.finishStep("write", ok("text"), { agents: byFallback });
  yield* run.finish();
  expect(armsBesides()).toEqual([]);
  expect(countedFor("r1")).toEqual({ chosen: "default", counted: null });
}));
