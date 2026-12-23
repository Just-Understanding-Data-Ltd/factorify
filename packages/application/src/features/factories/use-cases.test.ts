import { Effect } from "effect";
import { expect, it } from "vitest";
import { optimizerPlugin } from "@factorify/optimizer";
import { registerVerticalPlugin } from "../../workflows/plugins";
import { openWorkflowTest } from "../../workflows/run-workflow/testing";
import { listFactories, resetWorkflowView } from "./use-cases";

it("lists what people work with, without the built-in factory and its rubric or a column that nothing reads", () => Effect.runPromise(Effect.gen(function* () {
  const { db, deps } = yield* openWorkflowTest();
  yield* registerVerticalPlugin(db, optimizerPlugin);
  const { factories, rubrics } = yield* listFactories.run(deps, {});
  expect(factories.map(({ id }) => id)).toEqual(["auto", "fac"]);
  expect(rubrics.map(({ id }) => id)).toEqual(["rb"]);
  expect(factories[0]).toMatchObject({ approval_mode: "auto_approve", agents: [] });
  expect(factories[0]).not.toHaveProperty("payload_schema_json");
})));

it("records that a factory's page was put back as it came", () => Effect.runPromise(Effect.gen(function* () {
  const { deps } = yield* openWorkflowTest();
  yield* resetWorkflowView.run(deps, { factoryId: "fac" });
  expect(yield* deps.auditLog.page({ limit: 5 })).toContainEqual(
    expect.objectContaining({ actor: "operator", action: "workflow_view.reset", resource_type: "factory", resource_id: "fac" }),
  );
})));
