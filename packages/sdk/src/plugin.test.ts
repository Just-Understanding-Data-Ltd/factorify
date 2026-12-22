import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { defineFactory, definePlugin, workflow } from "./index";

const article = workflow("article", { version: 1, input: Schema.Null }, () => Effect.succeed("done"));
const rubric = { id: "house-style", passMark: 85, criteria: [{ id: "facts", label: "Facts are right", weight: 3, hardBlocker: true }] };

describe("definePlugin", () => {
  it("fills in what a factory leaves out, and lists rubrics and arms where they are loaded from", () => {
    const essay = defineFactory({
      id: "essay",
      name: "Essay",
      outputType: "text/markdown",
      workflow: article,
      rubric: { passMark: 70, criteria: [] },
      arms: [{ slug: "dry", config: { tone: "dry" } }],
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
          stagesJson: "[]",
          defaultRubricId: "essay-rubric",
          approvalMode: "needs_human_approve",
          autoApproveMinScore: 70,
          workflow: article,
        },
      ],
      rubrics: [{ id: "essay-rubric", name: "Essay rubric", version: "1.0.0", passThreshold: 70, criteriaJson: "[]" }],
      arms: [{ id: "essay-dry", factoryId: "essay", slug: "dry", status: "active", configJson: '{"tone":"dry"}' }],
    });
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
});
