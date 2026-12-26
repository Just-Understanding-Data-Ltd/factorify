/** What a run keeps of who answered its agents, and that a run in which somebody else did is no trial of its arm. */
import { runAnswers } from "@domains/factory-runs";
import { expect, it } from "@effect/vitest";
import type { AskedAgent } from "@factorify/sdk/protocol";
import { Effect } from "effect";
import { getRun } from "../../features/runs/use-cases";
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
  expect(runAnswers((yield* getRun.run(t.deps, { runId: "r1" })).run.answered_by_json)).toHaveLength(2);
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

// @spec INV-WF-167
it.effect("counts no trial of an arm for a run in which a fallback answered, however it ends", () => Effect.gen(function* () {
  yield* (yield* wrote("own", [{ agent: "writer", ...opus }])).finish();
  expect(t.arm()).toMatchObject({ trials: 1, successes: 1 });

  yield* (yield* wrote("passes", byFallback)).finish();
  yield* (yield* wrote("fails", byFallback)).finish(failed("too_short"));
  const run = yield* wrote("turned-down", byFallback);
  yield* run.ask({ kind: "review", name: "review" });
  yield* run.waitFor("review");
  yield* t.decide("turned-down", "review", "rejected");
  expect(t.arm()).toMatchObject({ trials: 1, successes: 1, reward_sum: 1 });
  // Nor when the control plane starts again, and gives runs from before a reward what they had earned.
  yield* runMigrations(t.db);
  expect(["own", "passes", "fails", "turned-down"].map(reward)).toEqual([1, null, null, null]);
}));
