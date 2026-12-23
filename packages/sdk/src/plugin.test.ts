import { Effect, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { Agent, type ArmConfig, defineFactory, definePlugin, type OutputType, Tool, workflow } from "./index";

const article = workflow("article", { version: 1, input: Schema.Null }, () => Effect.succeed("done"));
const Writer = Agent("writer", { instanceId: "codex-main" });
const rubric = { id: "house-style", passMark: 85, criteria: [{ id: "facts", label: "Facts are right", weight: 3, hardBlocker: true }] };

describe("definePlugin", () => {
  it("fills in what a factory leaves out, and lists rubrics and arms where they are loaded from", () => {
    const essay = defineFactory({
      id: "essay",
      name: "Essay",
      outputType: "text/markdown",
      workflow: article,
      agents: [Writer],
      rubric: { passMark: 70, criteria: [] },
      arms: [{ slug: "dry", config: { tone: "dry", agents: { writer: { model: "small" } } } }],
    });
    expect(definePlugin({ id: "example", name: "Example", factories: [essay] })).toEqual({
      id: "example",
      name: "Example",
      version: "1.0.0",
      factories: [
        {
          id: "essay",
          name: "Essay",
          version: "1.0.0",
          outputType: "text/markdown",
          defaultRubricId: "essay-rubric",
          approvalMode: "needs_human_approve",
          workflow: article,
          schemas: { input: { schema: { type: "null" }, definitions: {} } },
          agents: [{ name: "writer", instanceId: "codex-main" }],
        },
      ],
      rubrics: [{ id: "essay-rubric", name: "Essay rubric", version: "1.0.0", passThreshold: 70, criteriaJson: "[]" }],
      arms: [{ id: "essay-dry", factoryId: "essay", slug: "dry", status: "active", configJson: '{"tone":"dry","agents":{"writer":{"model":"small"}}}' }],
    });
  });

  it("takes any media type for what a factory makes", () => {
    expectTypeOf<"application/pdf" | "image/carousel" | "model/of-your-own">().toExtend<OutputType>();
    expectTypeOf<"film">().not.toExtend<OutputType>();
  });

  it("passes on what a factory opts in to: a reward made of metrics, agents that may be improved, how its work is reviewed, and what one piece of it is called", () => {
    const reward = { scoreWeight: 1, metrics: [{ metric: "signups", weight: 2, fullMarkAt: 50 }] };
    const improve = { agents: ["writer"], keep: ["Never name a competitor"] } as const;
    const review = { mode: "blind-comparison", quickTags: ["too long"], autoPlay: false } as const;
    const unit = { name: "article" };
    const factory = defineFactory({ id: "a", name: "A", outputType: "text/markdown", workflow: article, agents: [Writer], rubric, reward, improve, review, unit, arms: [] });
    expect(definePlugin({ id: "example", name: "Example", factories: [factory] }).factories[0]).toMatchObject({ reward, improve, review, unit });
  });

  it("says who supervises a factory, with the names of the agent's own tools, and keeps the tools for workers", () => {
    const Labels = Tool("labels", { description: "What people said of a run", input: Schema.Struct({ run: Schema.String }), run: () => Effect.succeed("good") });
    const agent = Agent("supervisor", { model: "large", tools: [Labels] });
    const supervised = { workflow: article, supervisor: { agent, every: "30 minutes", prompt: "Look at the new articles.", test: "pnpm test" } } as const;
    const [factory] = definePlugin({ id: "example", factories: [defineFactory(supervised)] }).factories;
    expect(factory?.supervisor).toEqual({ agent: { name: "supervisor", model: "large", tools: ["labels"] }, every: "30 minutes", prompt: "Look at the new articles.", test: "pnpm test" });
    expect(factory?.supervisorTools).toEqual([Labels]);

    const plain = defineFactory({ workflow: article, supervisor: { agent: Writer, every: "1 hour", prompt: "Look." } });
    expect(definePlugin({ id: "example", factories: [plain] }).factories[0]).not.toHaveProperty("supervisorTools");
  });

  it("keeps the workflows that earlier runs were made with", () => {
    const next = workflow("article", { version: 2, input: Schema.Null }, () => Effect.succeed("done"));
    const factory = { id: "a", name: "A", outputType: "text/markdown", workflow: next, previousWorkflows: [article], rubric, arms: [] } as const;
    const [made] = definePlugin({ id: "example", name: "Example", factories: [factory] }).factories;
    expect(made?.workflow).toBe(next);
    expect(made?.previousWorkflows).toEqual([article]);
  });

  it("lists a rubric that two factories share once", () => {
    const base = { outputType: "text/markdown", workflow: article, rubric, arms: [] } as const;
    const plugin = definePlugin({ id: "example", name: "Example", factories: [{ id: "a", name: "A", ...base }, { id: "b", name: "B", ...base }] });
    expect(plugin.rubrics.map(({ id }) => id)).toEqual(["house-style"]);
    expect(plugin.factories.map(({ defaultRubricId }) => defaultRubricId)).toEqual(["house-style", "house-style"]);
  });

  it("lets an arm change the agents a factory lists, and no others", () => {
    type Replacing<Name extends string> = { agents: { [N in Name]: { model: string } } };
    expectTypeOf<Replacing<"writer">>().toExtend<ArmConfig<"writer" | "critic">>();
    expectTypeOf<Replacing<"wirter">>().not.toExtend<ArmConfig<"writer" | "critic">>();
    expectTypeOf<Replacing<"writer">>().not.toExtend<ArmConfig<never>>();
    expectTypeOf<{ agents: { writer: string } }>().not.toExtend<ArmConfig<"writer">>();
  });
});
