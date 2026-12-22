import type { FactorifyVerticalPlugin } from "../../packages/application/src/control-plane/schemas";

/** Writes the approved draft to a file. A command stage reads its input as JSON on stdin and works in the run's folder. */
const WRITE_ARTICLE = `const fs = require("node:fs");
const { results } = JSON.parse(fs.readFileSync(0, "utf8"));
fs.writeFileSync("article.md", results.find((r) => r.stageId === "draft").output + "\\n");
process.stdout.write("Wrote article.md");`;

const stages = [
  {
    id: "research",
    kind: "research",
    capabilities: ["agent-bridge"],
    run: { agent: { prompt: "List the facts a short article titled \"{{title}}\" needs, one per line. Leave out anything you are unsure of." } },
  },
  {
    id: "draft",
    kind: "generate",
    capabilities: ["agent-bridge"],
    dependsOn: ["research"],
    run: { agent: { prompt: "Write a {{arm.tone}} 300-word article titled \"{{title}}\" in Markdown, from these facts only. Answer with the article alone.\n\n{{stages.research}}" } },
  },
  {
    id: "eval",
    kind: "eval",
    capabilities: ["agent-bridge"],
    dependsOn: ["draft"],
    // Below the pass mark, the draft is written again with this stage's answer as the note, at most twice.
    rework: { to: "draft", times: 2 },
    run: {
      agent: {
        prompt:
          "Judge the article against these criteria: {{rubric}}\n\nFacts:\n{{stages.research}}\n\nArticle:\n{{stages.draft}}\n\n" +
          'Answer only with JSON: {"score": 0 to 100, "blockers": how many hard blockers fail, "problems": ["what to change"]}',
      },
    },
  },
  { id: "human-review", kind: "human-review", dependsOn: ["eval"], rewindTo: "draft" },
  { id: "publish", kind: "publish", dependsOn: ["human-review"], run: { command: ["node", "-e", WRITE_ARTICLE], artifact: "article.md" } },
];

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
      stagesJson: JSON.stringify(stages),
    },
  ],
  arms: [
    {
      id: "arm-example-baseline",
      factoryId: "example-editorial",
      slug: "concise-baseline",
      status: "active",
      configJson: JSON.stringify({ provider: "claude", model: "sonnet", tone: "direct" }),
    },
  ],
};

export default plugin;
