import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { defaultWorkflowDetailViewConfig } from "@domains/factories/api";
import { factories, workflowViews } from "@domains/factories/schema";
import { createWorkflowViewsFactory } from "@domains/factories/testing";
import { BUILT_IN_FACTORIES } from "@domains/factory-runs/api";
import { optimizerPlugin } from "@factorify/optimizer";
import { Agent, ArtifactSchema, defineFactory, definePlugin, FileOf, TextOf, workflow } from "@factorify/sdk";
import { DEFAULT_REVIEW_SETTINGS } from "@factorify/sdk/protocol";
import { supervisorPlugin } from "@factorify/supervisor";
import { failureCode } from "../../platform/testing";
import { registerVerticalPlugin } from "../../workflows/plugins";
import { factory, openWorkflowTest } from "../../workflows/run-workflow/testing";
import { getFactory, getWorkflowView, listFactories, resetWorkflowView, saveWorkflowView } from "./use-cases";

/** A control plane that has made the factories of its own. */
const withBuiltIn = Effect.gen(function* () {
  const test = yield* openWorkflowTest();
  for (const plugin of [optimizerPlugin, supervisorPlugin]) yield* registerVerticalPlugin(test.db, plugin);
  return test;
});

it("lists what people work with, without the built-in factories and their rubrics or a column that nothing reads", () => Effect.runPromise(Effect.gen(function* () {
  const { deps } = yield* withBuiltIn;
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

describe("one factory as one document", () => {
  const Place = Schema.Struct({ town: Schema.String }).annotate({ identifier: "Place" });
  const guide = workflow(
    "town-guide",
    {
      version: 3,
      input: Schema.Struct({ place: Place, days: Schema.optionalKey(Schema.Number.annotate({ description: "How long they stay" })) }),
      output: TextOf("text/html"),
      agents: [Agent("writer", { model: "sonnet", instructions: "Write plainly." }), Agent("critic")],
      settings: { tone: Schema.Literals(["direct", "dry"]).annotate({ description: "How it speaks" }), words: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(300))).annotate({ description: "How long it is" }) },
    },
    () => Effect.succeed("<p>Go there.</p>"),
  );
  const townGuide = defineFactory({
    workflow: guide,
    approval: { from: 90 },
    rubric: { passMark: 80, criteria: { true: { label: "Every fact is true", weight: 3, blocker: true }, clear: { label: "Easy to follow" } } },
    arms: { direct: { settings: { tone: "direct" } }, dry: { settings: { tone: "dry" }, model: "opus", agents: { writer: { reasoning: "high" } }, status: "candidate" } },
    reward: { scoreWeight: 1, metrics: [{ metric: "views", weight: 2, fullMarkAt: 1000 }] },
    improve: { agents: ["writer"], keep: ["Name every place"] },
    supervisor: { agent: Agent("supervisor", { reasoning: "high" }), every: "1 day", prompt: "Look at the new guides." },
    review: { quickTags: ["Too long"] },
    unit: { name: "guide" },
  });
  const townGuides = definePlugin({ id: "towns", name: "Towns", version: "2", factories: [townGuide] });

  // @spec INV-WF-129
  it("says what its code says, in the words that the code has for it", () => Effect.runPromise(Effect.gen(function* () {
    const { db, deps } = yield* openWorkflowTest();
    yield* registerVerticalPlugin(db, townGuides);
    expect((yield* getFactory.execute(deps, { factoryId: "town-guide" })).output).toEqual({
      id: "town-guide",
      name: "Town guide",
      version: "1.0.0",
      vertical: "towns",
      workflow: { name: "town-guide", version: 3 },
      input: {
        type: "object",
        properties: { place: { $ref: "#/$defs/Place" }, days: { type: "number", description: "How long they stay" } },
        required: ["place"],
        additionalProperties: true,
        $defs: { Place: { type: "object", properties: { town: { type: "string" } }, required: ["town"], additionalProperties: true } },
      },
      output: { types: ["text/html"], schema: { type: "string", contentMediaType: "text/html" } },
      unit: { name: "guide" },
      settings: {
        type: "object",
        properties: { tone: { type: "string", enum: ["direct", "dry"], description: "How it speaks" }, words: { type: "integer", description: "How long it is", default: 300 } },
        required: ["tone"],
        additionalProperties: true,
      },
      agents: [{ name: "writer", model: "sonnet", instructions: "Write plainly." }, { name: "critic" }],
      rubric: {
        id: "town-guide-rubric",
        name: "Town guide rubric",
        version: "1.0.0",
        passMark: 80,
        criteria: [
          { id: "true", label: "Every fact is true", weight: 3, blocker: true },
          { id: "clear", label: "Easy to follow", weight: 1, blocker: false },
        ],
      },
      arms: [
        { id: "town-guide-direct", name: "direct", status: "active", settings: { tone: "direct" } },
        { id: "town-guide-dry", name: "dry", status: "candidate", model: "opus", agents: { writer: { reasoning: "high" } }, settings: { tone: "dry" } },
      ],
      approval: { mode: "auto_approve", minScore: 90, isChosen: false, byCode: { mode: "auto_approve", minScore: 90 } },
      stopped: null,
      reward: { scoreWeight: 1, metrics: [{ metric: "views", weight: 2, fullMarkAt: 1000 }] },
      improve: { agents: ["writer"], keep: ["Name every place"] },
      supervisor: { agent: { name: "supervisor", reasoning: "high" }, every: "1 day", prompt: "Look at the new guides." },
      review: { ...DEFAULT_REVIEW_SETTINGS, quickTags: ["Too long"] },
    });
  })));

  // @spec INV-WF-129
  it("says nothing of what its code does not say", () => Effect.runPromise(Effect.gen(function* () {
    const { deps } = yield* openWorkflowTest();
    expect((yield* getFactory.execute(deps, { factoryId: "fac" })).output).toEqual({
      id: "fac",
      name: "fac",
      version: "1.0.0",
      vertical: "test",
      workflow: { name: "article", version: 1 },
      input: null,
      output: null,
      unit: null,
      settings: null,
      agents: [],
      rubric: { id: "rb", name: "Rubric", version: "1", passMark: 80, criteria: [{ label: "clear" }] },
      arms: [{ id: "arm-1", name: "one", status: "active", settings: { tone: "dry" } }],
      approval: { mode: "needs_human_approve", minScore: null, isChosen: false, byCode: { mode: "needs_human_approve", minScore: null } },
      stopped: null,
      reward: null,
      improve: null,
      supervisor: null,
      review: DEFAULT_REVIEW_SETTINGS,
    });
  })));

  it("says of an arm why its runs would fail, and nothing of what an arm notes about itself", () => Effect.runPromise(Effect.gen(function* () {
    const { db, deps } = yield* openWorkflowTest();
    const stored = { ...townGuides, factories: townGuides.factories.map(({ schemas: _schemas, ...each }) => each) };
    const arms = [
      { id: "a", factoryId: "town-guide", slug: "warm", status: "active", configJson: '{"tone":"warm","role":"explore","configHash":"1","createdBy":"operator"}' },
      { id: "b", factoryId: "town-guide", slug: "deep", status: "active", configJson: '{"tone":"dry","model":"opus","reasoning":"endless"}' },
    ] as const;
    yield* registerVerticalPlugin(db, { ...stored, arms });
    yield* registerVerticalPlugin(db, { ...townGuides, arms: [] });
    const [warm, deep] = (yield* getFactory.run(deps, { factoryId: "town-guide" })).arms;
    expect(warm).toEqual({ id: "a", name: "warm", status: "active", settings: { tone: "warm" }, misfit: 'Expected "direct" | "dry" at ["tone"]' });
    expect(deep).toMatchObject({ name: "deep", settings: { tone: "dry" } });
    expect(deep?.misfit).toMatch(/^The arm's settings for agents cannot be used: .*"reasoning"/);
  })));

  const makes = <A, I extends Schema.Json>(what: string, types: ReadonlyArray<string>, output: Schema.Codec<A, I>) => ({
    what,
    types,
    makers: definePlugin({ id: "makers", name: "Makers", version: "1", factories: [defineFactory({ workflow: workflow("maker", { version: 1, input: Schema.Struct({}), output }, () => Effect.never) })] }),
  });
  it.each([
    makes("a file of one of two types", ["video/mp4", "video/webm"], FileOf("video/mp4", "video/webm")),
    makes("a file of any type", [], ArtifactSchema),
    makes("a file or nothing", ["image/png"], Schema.NullOr(FileOf("image/png"))),
    makes("nothing", [], Schema.Null),
    makes("text, which is kept as Markdown", ["text/markdown"], Schema.String),
    makes("a value", ["application/json"], Schema.Struct({ mimeType: Schema.Literal("text/csv") })),
    makes("a value that has a name", ["application/json"], Place),
    makes("a number", ["application/json"], Schema.Number),
    makes("text or a value", ["text/csv", "application/json"], Schema.Union([TextOf("text/csv"), Place, Schema.Array(Schema.Int)])),
  ])("says of which type the results are: $what", ({ makers, types }) => Effect.runPromise(Effect.gen(function* () {
    const { db, deps } = yield* openWorkflowTest();
    yield* registerVerticalPlugin(db, makers);
    const made = yield* getFactory.run(deps, { factoryId: "maker" });
    expect(made.output?.types).toEqual(types);
    expect(made.input).toEqual({ type: "object" });
  })));

  it("knows of an older factory which type its code gave, unless that is what it has without one", () => Effect.runPromise(Effect.gen(function* () {
    const { db, deps } = yield* openWorkflowTest();
    yield* registerVerticalPlugin(db, { id: "v", name: "V", version: "1", rubrics: [], arms: [], factories: [factory("films", { outputType: "video/mp4", defaultRubricId: "gone" })] });
    expect(yield* getFactory.run(deps, { factoryId: "films" })).toMatchObject({ output: { types: ["video/mp4"], schema: null }, rubric: null, arms: [] });
  })));

  it.each(["nowhere", ...BUILT_IN_FACTORIES])("is not there for %s", (factoryId) => Effect.runPromise(Effect.gen(function* () {
    const { deps } = yield* withBuiltIn;
    expect(yield* failureCode(getFactory.run(deps, { factoryId }))).toBe("not_found");
  })));
});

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
