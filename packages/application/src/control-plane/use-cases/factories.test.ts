import { Effect } from "effect";
import { expect, it } from "vitest";
import { optimizerPlugin } from "@factorify/optimizer";
import { registerVerticalPlugin } from "../plugins";
import { openWorkflowTest } from "../run-workflow/testing";
import { listFactories } from "./factories";

it("lists what people work with, without the built-in factory and its rubric or a column that nothing reads", () => Effect.runPromise(Effect.gen(function* () {
  const { db, deps } = yield* openWorkflowTest();
  yield* registerVerticalPlugin(db, optimizerPlugin);
  const { factories, rubrics } = yield* listFactories.run(deps, {});
  expect(factories.map(({ id }) => id)).toEqual(["auto", "fac"]);
  expect(rubrics.map(({ id }) => id)).toEqual(["rb"]);
  expect(factories[0]).toMatchObject({ approval_mode: "auto_approve", agents: [] });
  expect(factories[0]).not.toHaveProperty("payload_schema_json");
  yield* db.close();
})));
