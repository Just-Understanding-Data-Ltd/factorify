import { Effect } from "effect";
import { expect, it } from "vitest";
import { defaultWorkflowDetailViewConfig } from "@domains/factories/api";
import { factories, workflowViews } from "@domains/factories/schema";
import { createWorkflowViewsFactory } from "@domains/factories/testing";
import { optimizerPlugin } from "@factorify/optimizer";
import { registerVerticalPlugin } from "../../workflows/plugins";
import { openWorkflowTest } from "../../workflows/run-workflow/testing";
import { getWorkflowView, listFactories, resetWorkflowView, saveWorkflowView } from "./use-cases";

it("lists what people work with, without the built-in factory and its rubric or a column that nothing reads", () => Effect.runPromise(Effect.gen(function* () {
  const { db, deps } = yield* openWorkflowTest();
  yield* registerVerticalPlugin(db, optimizerPlugin);
  const { factories: listed, rubrics } = yield* listFactories.run(deps, {});
  expect(listed.map(({ id }) => id)).toEqual(["auto", "fac"]);
  expect(rubrics.map(({ id }) => id)).toEqual(["rb"]);
  expect(listed[0]).toMatchObject({ approval: { mode: "auto_approve", minScore: 90 }, agents: [] });
  for (const column of ["payload_schema_json", "approval_mode", "chosen_approval_mode"]) expect(listed[0]).not.toHaveProperty(column);
})));

it("says what a run of a factory is given, as far as its workflow does", () => Effect.runPromise(Effect.gen(function* () {
  const { db, deps } = yield* openWorkflowTest();
  const given = listFactories.run(deps, {}).pipe(Effect.map(({ factories: [first] }) => first?.inputFields));
  expect(yield* given).toEqual([]);
  const input = { type: "object", properties: { topic: { type: "string", description: "What it is about" }, sources: { type: "array", items: { type: "string" } } }, required: ["topic"] };
  db.orm.update(factories).set({ payload_schema_json: JSON.stringify({ input: { schema: input, definitions: {} } }) }).run();
  expect(yield* given).toEqual([
    { key: "topic", label: "Topic", type: "string", description: "What it is about", isRequired: true, example: "An example" },
    { key: "sources", label: "Sources", type: "json", isRequired: false, example: ["An example"] },
  ]);
})));

it("records that a factory's page was put back as it came", () => Effect.runPromise(Effect.gen(function* () {
  const { deps } = yield* openWorkflowTest();
  yield* resetWorkflowView.run(deps, { factoryId: "fac" });
  expect(yield* deps.auditLog.page({ limit: 5 })).toContainEqual(
    expect.objectContaining({ actor: "operator", action: "workflow_view.reset", resource_type: "factory", resource_id: "fac" }),
  );
})));

it("keeps what still counts of a page's layout that an older version stored, or an older command line sends", () => Effect.runPromise(Effect.gen(function* () {
  const { db, deps } = yield* openWorkflowTest();
  const layout = { factoryId: "fac", defaultTab: "timeline", visibleTabs: ["timeline", "history"] };
  const actions = { sendSignal: false, agentThread: true, annotate: true };
  const topic = { label: "Topic", jsonPath: "payload.topic" };
  const older = {
    ...layout,
    sections: [
      { id: "summary", enabled: true, defaultExpanded: true },
      { id: "input_results", enabled: false, defaultExpanded: false },
      { id: "history_tabs", enabled: false, defaultExpanded: true },
    ],
    actions: { ...actions, spawnSubWorkflow: false, resumeFromStage: false },
    customMetadataFields: [{ key: "meta_0_topic", ...topic }],
    customPanels: [{ id: "notes", title: "Notes", source: "metrics", kind: "json" }],
  };
  const config = { ...layout, sections: [{ id: "input_results", enabled: false }], actions, customMetadataFields: [topic] };
  db.orm.insert(workflowViews).values(createWorkflowViewsFactory({ factory_id: "fac", config_json: JSON.stringify(older) })).run();
  expect(yield* getWorkflowView.run(deps, { factoryId: "fac" })).toEqual({ factoryId: "fac", config });
  expect((yield* saveWorkflowView.execute(deps, older)).output).toEqual({ ok: true, factoryId: "fac", config });

  db.orm.update(workflowViews).set({ config_json: "{}" }).run();
  expect(yield* getWorkflowView.run(deps, { factoryId: "fac" })).toEqual({ factoryId: "fac", config: defaultWorkflowDetailViewConfig("fac") });
})));

// The graph had a tab of its own, "dag", and now stands above the entries.
it.each([
  { was: ["dag", ["compact", "timeline", "history", "dag"]], is: ["compact", ["compact", "timeline", "history"]] },
  { was: ["timeline", ["timeline", "dag"]], is: ["timeline", ["timeline", "compact"]] },
  { was: ["dag", ["dag"]], is: ["compact", ["compact"]] },
])("shows the entries where a page's layout names the graph: $was", ({ was: [defaultTab, visibleTabs], is }) => Effect.runPromise(Effect.gen(function* () {
  const { db, deps } = yield* openWorkflowTest();
  const { sections, actions, customMetadataFields } = defaultWorkflowDetailViewConfig("fac");
  const older = { factoryId: "fac", defaultTab, visibleTabs, sections, actions, customMetadataFields };
  const config = { ...older, defaultTab: is[0], visibleTabs: is[1] };
  db.orm.insert(workflowViews).values(createWorkflowViewsFactory({ factory_id: "fac", config_json: JSON.stringify(older) })).run();
  expect(yield* getWorkflowView.run(deps, { factoryId: "fac" })).toEqual({ factoryId: "fac", config });
  expect((yield* saveWorkflowView.execute(deps, older)).output).toEqual({ ok: true, factoryId: "fac", config });
  expect(yield* getWorkflowView.run(deps, { factoryId: "fac" })).toEqual({ factoryId: "fac", config });
})));
