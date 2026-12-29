import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { plansOfEffect } from "@factorify/testing/testing";
import { later, T0, t, useWorkflowTest } from "../../workflows/run-workflow/testing";
import { WaitingReviewsSchema } from "../../platform/schemas-diagnosis";
import { execute } from "../../platform/testing";

useWorkflowTest();

const reviews = (input: { readonly factoryId?: string } = {}) =>
  execute(t.deps, "runs.reviews", input).pipe(Effect.map(({ output }) => Schema.decodeUnknownSync(WaitingReviewsSchema)(output).reviews));

it.effect("lists what waits for a person, the longest first, with the steps it may be sent back to", () => Effect.gen(function* () {
  expect(yield* reviews()).toEqual([]);
  const first = yield* t.begin("r1");
  yield* first.judge("judge", 72, 2);
  yield* first.ask({ kind: "review", name: "approve" });
  yield* first.waitFor("approve");
  later(60_000);
  yield* t.push("r2", "auto");
  const second = yield* t.take("r2");
  yield* second.ask({ kind: "review", name: "look" });
  yield* second.waitFor("look");
  const [one, two] = [yield* t.gate("r1", "approve"), yield* t.gate("r2", "look")];
  const listed = yield* reviews();
  expect(listed).toEqual([
    {
      approvalId: one,
      review: "approve",
      runId: "r1",
      title: "r1",
      factoryId: "fac",
      score: 72,
      passMark: 80,
      blockers: 2,
      since: new Date(T0).toISOString(),
      steps: ["write"],
      goesBackTo: "write",
      workspaceId: null,
    },
    {
      approvalId: two,
      review: "look",
      runId: "r2",
      title: "r2",
      factoryId: "auto",
      score: null,
      passMark: 80,
      blockers: 0,
      since: new Date(T0 + 60_000).toISOString(),
      steps: [],
      goesBackTo: null,
      workspaceId: null,
    },
  ]);
  expect((yield* reviews({ factoryId: "auto" })).map(({ runId }) => runId)).toEqual(["r2"]);
  yield* t.decide("r1", "approve", "approved");
  expect((yield* reviews()).map(({ runId }) => runId)).toEqual(["r2"]);
}));

it.effect("sends a run back to where its workflow says, unless the reviewer names a step", () => Effect.gen(function* () {
  const attempt = yield* t.begin("r1");
  yield* attempt.step("draw");
  yield* attempt.ask({ kind: "review", name: "approve", rewindTo: "write" });
  yield* attempt.waitFor("approve");
  expect((yield* reviews())[0]).toMatchObject({ steps: ["write", "draw"], goesBackTo: "write" });
}));

// @spec INV-DISPATCH-107
it.effect("reads the runs of all the reviews at once, and nothing of what their steps gave", () => Effect.gen(function* () {
  const plans = Effect.suspend(() => plansOfEffect(t.db.raw, reviews()));
  const hold = Effect.fnUntraced(function* (runId: string) {
    const attempt = yield* t.begin(runId);
    yield* attempt.ask({ kind: "review", name: "approve" });
    yield* attempt.waitFor("approve");
  });
  yield* hold("r1");
  const ofOne = yield* plans;
  yield* hold("r2");
  yield* hold("r3");
  expect(yield* plans).toEqual(ofOne);
  // What a step gave can be megabytes, and nobody is shown it in the list.
  t.db.raw.exec("UPDATE workflow_journal SET result_json = 'nothing that can be read' WHERE kind = 'step'");
  expect((yield* reviews()).map(({ runId, steps, goesBackTo }) => [runId, steps, goesBackTo])).toEqual(["r1", "r2", "r3"].map((runId) => [runId, ["write"], "write"]));
}));
