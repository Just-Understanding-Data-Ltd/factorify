import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Agent, ArtifactSchema, defineFactory, definePlugin, type Factory, FileOf, humanReview, isWorkflow, runChild, type StepFailed, TextOf, workflow, type WorkflowRun } from "./index";
import type { Settings } from "./arm-settings";
import { fieldsOf, whyItDoesNotFit } from "./protocol";
import { testWorkflow, type WorkflowTest } from "./testing";

const Writer = Agent("writer", { instructions: "Write plainly" });
const Critic = Agent("critic");

const Words = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(300)));
const article = workflow(
  "short-article",
  { version: 3, input: Schema.Struct({ audience: Schema.optionalKey(Schema.String) }), agents: [Writer, Critic], settings: { tone: Schema.Literals(["direct", "dry"]), words: Words } },
  ({ audience = "everybody" }, { settings }) => Effect.succeed(`${settings.words} ${settings.tone} words for ${audience}`),
);
const plain = workflow("plain-note", { version: 1, input: Schema.Struct({}) }, () => Effect.succeed("done"));

const editorial = defineFactory({
  workflow: article,
  approval: { from: 90 },
  rubric: { passMark: 85, criteria: { true: { label: "Every fact is true", weight: 3, blocker: true }, clear: { label: "A newcomer can follow it" } } },
  arms: {
    direct: { settings: { tone: "direct" }, model: "sonnet" },
    dry: { id: "arm-dry", status: "candidate", settings: { tone: "dry", words: 200 }, agents: { writer: { reasoning: "high" } } },
  },
  improve: { agents: ["writer"] },
});
const whyItFailed = (test: Pick<WorkflowTest<Schema.Json>, "state">): string => {
  const state = test.state();
  return state.status === "failed" ? state.error.message : `It is ${state.status}`;
};
const loaded = (...factories: Parameters<typeof definePlugin>[0]["factories"]) => definePlugin({ id: "example", factories });

describe("defineFactory", () => {
  it("fills in what its workflow says already", () => {
    expect(loaded(editorial)).toMatchObject({
      name: "Example",
      factories: [
        {
          id: "short-article",
          name: "Short article",
          version: "1.0.0",
          outputType: "text/markdown",
          defaultRubricId: "short-article-rubric",
          approvalMode: "auto_approve",
          autoApproveMinScore: 90,
          agents: [{ name: "writer", instructions: "Write plainly" }, { name: "critic" }],
          improve: { agents: ["writer"] },
        },
      ],
      rubrics: [
        {
          id: "short-article-rubric",
          name: "Short article rubric",
          passThreshold: 85,
          criteriaJson: JSON.stringify([
            { id: "true", label: "Every fact is true", weight: 3, hardBlocker: true },
            { id: "clear", label: "A newcomer can follow it", weight: 1, hardBlocker: false },
          ]),
        },
      ],
      // An arm is stored flat, as it always was.
      arms: [
        { id: "short-article-direct", factoryId: "short-article", slug: "direct", status: "active", configJson: '{"model":"sonnet","tone":"direct"}' },
        { id: "arm-dry", factoryId: "short-article", slug: "dry", status: "candidate", configJson: '{"agents":{"writer":{"reasoning":"high"}},"tone":"dry","words":200}' },
      ],
    });
  });

  it("needs no more than a workflow, when that has no setting without a default", () => {
    const { factories, rubrics, arms } = loaded(defineFactory({ workflow: plain }));
    expect(factories).toMatchObject([{ id: "plain-note", name: "Plain note", approvalMode: "needs_human_approve", agents: [] }]);
    expect(rubrics).toMatchObject([{ passThreshold: 85, criteriaJson: "[]" }]);
    expect(arms).toEqual([{ id: "plain-note-baseline", factoryId: "plain-note", slug: "baseline", status: "active", configJson: "{}" }]);
    // A rubric can be a pass mark alone, and a factory can have no arm at all.
    expect(loaded(defineFactory({ workflow: plain, rubric: { passMark: 70 }, arms: {} }))).toMatchObject({ rubrics: [{ passThreshold: 70, criteriaJson: "[]" }], arms: [] });
  });

  it("says who approves in one word, or with a score", () => {
    const modes = (["person", "auto", "afterwards", { from: 0 }] as const).map((approval) => {
      const { approvalMode, autoApproveMinScore } = defineFactory({ workflow: plain, approval });
      return [approvalMode, autoApproveMinScore];
    });
    expect(modes).toEqual([["needs_human_approve", undefined], ["auto_approve", undefined], ["review_after", undefined], ["auto_approve", 0]]);
  });

  it("takes what is made from the workflow's output, and else keeps its text as Markdown", () => {
    const typeOf = (output: Schema.Codec<string | typeof ArtifactSchema.Type>) => defineFactory({ workflow: workflow("made", { version: 1, input: Schema.Null, output }, () => Effect.succeed("x")) }).outputType;
    expect(typeOf(TextOf("text/csv"))).toBe("text/csv");
    expect(typeOf(FileOf("video/mp4"))).toBe("video/mp4");
    // A text beside a file: the text needs a file to be kept in, and the other has a type of its own.
    expect(typeOf(Schema.Union([FileOf("video/mp4"), TextOf("text/html")]))).toBe("text/html");
    expect(typeOf(Schema.Union([Schema.String, ArtifactSchema]))).toBe("text/markdown");
    expect(defineFactory({ workflow: plain }).outputType).toBe("text/markdown");
  });

  // @spec INV-WF-122
  it.effect("holds a workflow to the type of file that it says it makes", () =>
    Effect.gen(function* () {
      const file = { uri: "memory://film.mp4", sha256: "0", bytes: 1 };
      const film = (mimeType: string) => workflow("film", { version: 1, input: Schema.Null, output: FileOf("video/mp4", "video/webm") }, () => Effect.succeed({ ...file, mimeType }));
      expect((yield* testWorkflow(film("video/webm"), { input: null })).state()).toMatchObject({ status: "finished", value: { mimeType: "video/webm" } });
      const other = yield* testWorkflow(film("image/png"), { input: null });
      expect(other.state()).toMatchObject({ status: "failed", error: { signature: "value_not_json" } });
      expect(whyItFailed(other)).toContain('"video/mp4" | "video/webm"');
    }));

  it("gives everything else the names and ids that it is given", () => {
    const factory = defineFactory({
      id: "essays",
      name: "Essays for school",
      version: "2.0.0",
      workflow: plain,
      previousWorkflows: [article],
      rubric: { id: "house-style", name: "House style", version: "4", passMark: 70 },
      review: { quickTags: ["too long"] },
    });
    const { factories, rubrics, arms } = definePlugin({ id: "school", name: "School work", version: "3", factories: [factory] });
    expect(factories[0]).toMatchObject({ id: "essays", name: "Essays for school", version: "2.0.0", defaultRubricId: "house-style", review: { quickTags: ["too long"] } });
    expect(factories[0]?.previousWorkflows).toEqual([article]);
    expect(rubrics).toEqual([{ id: "house-style", name: "House style", version: "4", passThreshold: 70, criteriaJson: "[]" }]);
    expect(arms).toMatchObject([{ id: "essays-baseline", factoryId: "essays" }]);
  });
});

describe("a factory as data", () => {
  // @spec INV-WF-124
  it("says what its workflow takes, what it answers with and what an arm can set, where the workflow does", () => {
    const [said] = loaded(editorial).factories;
    expect(said?.schemas?.input).toEqual({ schema: { type: "object", properties: { audience: { type: "string" } }, additionalProperties: true }, definitions: {} });
    expect(said?.schemas?.settings?.schema).toMatchObject({ properties: { tone: { type: "string", enum: ["direct", "dry"] }, words: { type: "integer" } }, required: ["tone"] });
    expect(said?.schemas?.output).toBeUndefined();
    const table = workflow("table", { version: 1, input: Schema.Null, output: TextOf("text/csv") }, () => Effect.succeed("a,b"));
    expect(loaded(defineFactory({ workflow: table })).factories[0]?.schemas).toEqual({
      input: { schema: { type: "null" }, definitions: {} },
      output: { schema: { type: "string", contentMediaType: "text/csv" }, definitions: {} },
    });
    // A workflow made with an older copy of the SDK says nothing.
    const { schemas: _schemas, ...before } = plain;
    expect(loaded(defineFactory({ workflow: before })).factories[0]).not.toHaveProperty("schemas");
  });

  const settingsOf = (settings: Settings) => workflow("varied", { version: 1, input: Schema.Null, settings }, () => Effect.succeed("done")).schemas?.().settings;

  // @spec INV-WF-124
  it("says what each setting is when an arm leaves it out, and what is written of it, before its default or after", () => {
    const Letter = Schema.Literals(["a", "b"]).annotate({ identifier: "Letter" });
    const settings = settingsOf({
      tone: Schema.Literals(["direct", "dry"]).annotate({ description: "How it sounds" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("direct"))),
      words: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(300))).annotate({ description: "How long it is" }),
      pages: Schema.NumberFromString.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(3))),
      first: Letter.pipe(Schema.withDecodingDefaultKey(Effect.succeed("a"))),
      last: Letter,
      note: Schema.optionalKey(Schema.String),
    });
    const fields = settings ? fieldsOf(settings) : [];
    expect(Object.fromEntries(fields.map(({ name, schema }) => [name, [schema["default"], schema["description"]]]))).toEqual({
      tone: ["direct", "How it sounds"],
      words: [300, "How long it is"],
      pages: ["3", undefined],
      first: ["a", undefined],
      last: [undefined, undefined],
      note: [undefined, undefined],
    });
    // An arm must still set the one that has none, and no more is asked of it than before.
    expect(fields.flatMap(({ name, isRequired }) => (isRequired ? [name] : []))).toEqual(["last"]);
    expect(settings && whyItDoesNotFit(settings, { last: "b" })).toBeUndefined();
    expect(settings && whyItDoesNotFit(settings, { last: "b", tone: "bold" })).toBe('Expected "direct" | "dry" at ["tone"]');
    expect(settingsOf({})).toEqual({ schema: { not: { type: "null" } }, definitions: {} });
  });

  it("does without a default that is worked out when a run begins", () => {
    const later = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.promise(() => Promise.resolve("later"))));
    expect(settingsOf({ later, tone: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("dry"))) })?.schema).toMatchObject({ properties: { later: { type: "string" }, tone: { type: "string", default: "dry" } } });
    expect(settingsOf({ later })?.schema["properties"]).toEqual({ later: { type: "string" } });
  });
});

describe("a factory in the old form", () => {
  const criteria = [{ id: "facts", label: "Facts are right", weight: 0, hardBlocker: true }];
  const old = defineFactory({
    id: "essay",
    name: "Essay",
    version: "1.2.0",
    outputType: "text/html",
    workflow: plain,
    agents: [Writer],
    approvalMode: "needs_human_approve",
    autoApproveMinScore: 90,
    rubric: { passMark: 70, criteria },
    arms: [{ slug: "dry", config: { tone: "dry", provider: "codex", agents: { writer: { model: "small" } } } }, { slug: "wet", id: "arm-wet", config: {} }],
  });

  it("is loaded as it was", () => {
    const plugin = loaded(old);
    expect(plugin).toMatchObject({
      factories: [{ id: "essay", name: "Essay", version: "1.2.0", outputType: "text/html", approvalMode: "needs_human_approve", autoApproveMinScore: 90, agents: [{ name: "writer" }] }],
      rubrics: [{ id: "essay-rubric", name: "Essay rubric", passThreshold: 70, criteriaJson: JSON.stringify(criteria) }],
      arms: [{ id: "essay-dry", configJson: '{"tone":"dry","provider":"codex","agents":{"writer":{"model":"small"}}}' }, { id: "arm-wet", configJson: "{}" }],
    });
  });

  it("is loaded the same way without defineFactory", () => {
    const written = { id: "essay", name: "Essay", outputType: "text/markdown", workflow: plain, rubric: { passMark: 70, criteria }, arms: [{ slug: "dry", config: { tone: "dry" } }] } as const;
    expect(loaded(written)).toEqual(loaded(defineFactory(written)));
  });

  it("wins with an old field over what the workflow says, and adds its agents to the workflow's", () => {
    const factory = defineFactory({ workflow: article, outputType: "text/plain", approval: "auto", approvalMode: "review_after", agents: [Agent("critic", { model: "large" }), Agent("editor")], arms: [] });
    expect(loaded(factory).factories[0]).toMatchObject({
      outputType: "text/plain",
      approvalMode: "review_after",
      agents: [{ name: "writer", instructions: "Write plainly" }, { name: "critic", model: "large" }, { name: "editor" }],
    });
    expect(factory.arms).toEqual([]);
  });
});

describe("the settings of a run", () => {
  const made = (arm: Schema.JsonObject, armId?: string) => Effect.map(testWorkflow(article, { input: {}, arm, ...(armId === undefined ? {} : { armId }) }), (test) => test.state());

  it.effect("are those of its arm, with defaults for what it leaves out", () =>
    Effect.gen(function* () {
      expect(yield* made({ tone: "dry", model: "sonnet", provider: "claude", left: "over" })).toEqual({ status: "finished", value: "300 dry words for everybody" });
      expect(yield* made({ tone: "direct", words: 20 })).toMatchObject({ value: "20 direct words for everybody" });
    }));

  // @spec INV-WF-120
  it.effect("end the run before it does anything when the arm does not fit, and say which arm, which setting and what is allowed", () =>
    Effect.gen(function* () {
      const failed = (message: string) => ({ status: "failed", error: { step: "arm", signature: "arm_malformed", message } });
      expect(yield* made({ tone: "bold" }, "arm-1")).toEqual(failed('The arm "arm-1" does not fit short-article@3: "tone" is "bold". Expected "direct" | "dry"'));
      expect(yield* made({}, "default")).toEqual(failed('A run without an arm does not fit short-article@3: "tone" is not set. Expected "direct" | "dry"'));
      // An older control plane does not say which arm it is.
      expect(yield* made({ tone: 3, words: "many" })).toEqual(
        failed(`The run's arm does not fit short-article@3: "tone" is 3. Expected "direct" | "dry"; "words" is "many". Expected number`),
      );
    }));

  it.effect("may hold objects, and a fault inside one is named by its place", () =>
    Effect.gen(function* () {
      const spoken = workflow("spoken", { version: 1, input: Schema.Null, settings: { voice: Schema.Struct({ name: Schema.String, speed: Schema.Finite }) } }, (_, { settings }) => Effect.succeed(settings.voice.name));
      const test = yield* testWorkflow(spoken, { input: null, arm: { voice: { name: "Ada", speed: "fast" } } });
      expect(whyItFailed(test)).toContain('"voice" is {"name":"Ada","speed":"fast"}. Expected number at ["speed"]');
    }));
});

describe("a child run of a factory", () => {
  const Clip = Schema.Struct({ seconds: Schema.Int });
  const clips = defineFactory({
    id: "clips",
    workflow: workflow("clip", { version: 1, input: Schema.Struct({ at: Schema.Date }), output: Clip, settings: { look: Schema.Literals(["warm", "cold"]) } }, () => Effect.succeed({ seconds: 5 })),
    arms: { warm: { settings: { look: "warm" } }, cold: { id: "arm-cold", settings: { look: "cold" } } },
  });

  it.effect("takes its input and one of its arms, and answers with what its workflow returns", () =>
    Effect.gen(function* () {
      const at = new Date("2026-02-03T00:00:00.000Z");
      const film = workflow("film", { version: 1, input: Schema.Null, output: Schema.Int }, () =>
        Effect.gen(function* () {
          const cold = yield* runChild("cold", clips, { title: "Opening", input: { at }, arm: "cold", parentClosePolicy: "abandon" });
          const any = yield* runChild("any", clips, { title: "Ending", input: { at } });
          return cold.seconds + any.seconds;
        }),
      );
      const test = yield* testWorkflow(film, { input: null });
      const wait = { kind: "child", factoryId: "clips", input: { at: at.toISOString() } };
      expect(test.entries()[0]?.wait).toEqual({ ...wait, name: "cold", title: "Opening", armId: "arm-cold", parentClosePolicy: "abandon" });
      yield* test.finishChild("cold", { seconds: 5 });
      // Without an arm, the factory's bandit chooses one.
      expect(test.entries()[1]?.wait).toEqual({ ...wait, name: "any", title: "Ending" });
      expect(yield* test.finishChild("any", { seconds: 7 })).toEqual({ status: "finished", value: 12 });
    }));

  // @spec INV-DISPATCH-118
  it.effect("is of the workspace that its start names, or else left to that of the run that starts it, which the run's code can read", () =>
    Effect.gen(function* () {
      const at = new Date("2026-02-03T00:00:00.000Z");
      const film = workflow("film", { version: 1, input: Schema.Null, output: Schema.String }, (_input, run) =>
        Effect.gen(function* () {
          yield* runChild("same", clips, { title: "Opening", input: { at } });
          yield* runChild("other", clips, { title: "Ending", input: { at }, workspaceId: "south" });
          return run.workspaceId ?? "none";
        }),
      );
      const wait = { kind: "child", factoryId: "clips", input: { at: at.toISOString() } };
      for (const [workspaceId, read] of [["north", "north"], [undefined, "none"]] as const) {
        const test = yield* testWorkflow(film, { input: null, ...(workspaceId === undefined ? {} : { workspaceId }) });
        // Nothing is said of it, so that the control plane gives the child what its parent has.
        expect(test.entries()[0]?.wait).toEqual({ ...wait, name: "same", title: "Opening" });
        yield* test.finishChild("same", { seconds: 5 });
        expect(test.entries()[1]?.wait).toEqual({ ...wait, name: "other", title: "Ending", workspaceId: "south" });
        expect(yield* test.finishChild("other", { seconds: 7 })).toEqual({ status: "finished", value: read });
      }
    }));
});

describe("types", () => {
  it("knows a factory by its input, its answer and its arms", () => {
    expectTypeOf(editorial).toEqualTypeOf<Factory<{ readonly audience?: string }, Schema.Json, "direct" | "dry">>();
    expectTypeOf(defineFactory({ workflow: plain })).toEqualTypeOf<Factory<Record<never, never>, Schema.Json, "baseline">>();
    expectTypeOf(runChild("child", editorial, { title: "A", input: {}, arm: "dry" })).toEqualTypeOf<Effect.Effect<Schema.Json, StepFailed, WorkflowRun>>();
  });

  it("gives the code its settings as their schemas describe them", () => {
    workflow("typed", { version: 1, input: Schema.Null, settings: { tone: Schema.Literals(["direct", "dry"]), words: Words, hook: Schema.optionalKey(Schema.String) } }, (_, { settings }) => {
      expectTypeOf(settings).toEqualTypeOf<{ readonly tone: "direct" | "dry"; readonly words: number; readonly hook?: string }>();
      return Effect.succeed(null);
    });
    workflow("bare", { version: 1, input: Schema.Null }, (_, { settings }) => {
      expectTypeOf(settings).toEqualTypeOf<Record<never, never>>();
      return Effect.as(humanReview("look"), null);
    });
    expect(isWorkflow(plain)).toBe(true);
  });
});
