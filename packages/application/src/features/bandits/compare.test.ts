import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { execute } from "../../platform/testing";
import { t, useWorkflowTest } from "../../workflows/run-workflow/testing";

useWorkflowTest();

/** A result of the title "Rivers" that was scored and waits for a person. */
const waiting = Effect.fnUntraced(function* (runId: string, armId: string, score: number) {
  yield* t.deps.queueAndon.pushBatch("default", { factoryId: "fac", armId, items: [{ runId, title: "Rivers", payloadJson: '{"topic":"rivers"}' }] });
  const attempt = yield* t.take(runId);
  yield* attempt.judge("judge", score);
  yield* attempt.ask({ kind: "review", name: "look", rewindTo: "judge" });
  yield* attempt.waitFor("look");
});

it.effect("compares two arms by the same item while a person has yet to look at either, and leaves what they earned alone", () => Effect.gen(function* () {
  const compared = (query: object) => execute(t.deps, "bandits.compare", query).pipe(Effect.map(({ output }) => output));
  const earned = () => t.db.raw.prepare("SELECT id, trials, reward_sum FROM bandit_arms ORDER BY id").all();
  yield* waiting("r1", "arm-1", 92);
  expect(yield* compared({})).toEqual({ comparisons: [] });
  const before = earned();
  yield* waiting("r2", "arm-2", 84);
  expect(yield* compared({ factoryId: "fac" })).toEqual({
    comparisons: [{ factoryId: "fac", one: "arm-1", other: "arm-2", items: 1, oneBetter: 1, otherBetter: 0, same: 0, meanDifference: 8, chance: 1 }],
  });
  expect(yield* compared({ factoryId: "auto" })).toEqual({ comparisons: [] });
  expect(earned()).toEqual(before);
}));
