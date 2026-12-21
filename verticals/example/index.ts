import type { FactorifyVerticalPlugin } from "../../packages/application/src/control-plane/schemas";

export const plugin: FactorifyVerticalPlugin = {
  id: "example",
  name: "Example Reference Factories",
  version: "1.0.0",
  rubrics: [
    {
      id: "example-editorial-v1",
      name: "Editorial Clarity & Fact Rubric",
      version: "1.0.0",
      passThreshold: 85,
      criteriaJson: JSON.stringify([
        { id: "fact_accuracy", label: "All facts verified", weight: 3, hardBlocker: true },
        { id: "reader_clarity", label: "Clear reader-first explanation", weight: 2, hardBlocker: false },
        { id: "zero_slop", label: "Zero filler or AI slop", weight: 2, hardBlocker: false },
      ]),
    },
  ],
  factories: [
    {
      id: "example-editorial",
      name: "Editorial Article Factory",
      version: "1.0.0",
      outputType: "text/markdown",
      defaultRubricId: "example-editorial-v1",
      approvalMode: "needs_human_approve",
      autoApproveMinScore: 90,
      stagesJson: JSON.stringify([
        { id: "research", kind: "research", dependsOn: [] },
        { id: "draft", kind: "generate", dependsOn: ["research"] },
        { id: "eval", kind: "eval", dependsOn: ["draft"] },
        { id: "human-review", kind: "human-review", dependsOn: ["eval"] },
        { id: "publish", kind: "publish", dependsOn: ["human-review"] },
      ]),
    },
  ],
  arms: [
    {
      id: "arm-example-baseline",
      factoryId: "example-editorial",
      slug: "concise-baseline",
      status: "active",
      configJson: JSON.stringify({ model: "claude-cli:sonnet", tone: "direct" }),
    },
  ],
};

export default plugin;
