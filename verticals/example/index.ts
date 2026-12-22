import { agent, ArtifactSchema, command, defineFactory, definePlugin, humanReview, judge, publishFile, step, workflow } from "@tx-agent-kit/sdk";
import { Effect, Schema } from "effect";

/** The first draft, and at most two more when the check turns one down. */
const MAX_DRAFTS = 3;

/** Every agent takes a slot in the worker's agent lane. */
const onAgentLane = { needs: ["agent-bridge"] };

/** Research, write, have it judged, wait for a person, publish. The title is all it needs, so it asks for no input. */
export const article = workflow("example-article", { version: 1, input: Schema.Struct({}) }, (_input, run) =>
  Effect.gen(function* () {
    const facts = yield* step(
      "research",
      onAgentLane,
      agent({ prompt: `List the facts a short article titled "${run.title}" needs, one per line. Leave out anything you are unsure of.` }),
    );

    const tone = typeof run.arm["tone"] === "string" ? run.arm["tone"] : "direct";
    const brief = `Write a ${tone} 300-word article titled "${run.title}" in Markdown, from these facts only. Answer with the article alone.\n\n${facts}`;
    const judged = (draft: string) =>
      agent({
        prompt:
          `Judge the article against these criteria: ${run.rubric ?? ""}\n\nFacts:\n${facts}\n\nArticle:\n${draft}\n\n` +
          'Answer only with JSON: {"score": 0 to 100, "blockers": how many hard blockers fail, "problems": ["what to change"]}',
      });

    let n = 1;
    let draft = yield* step("draft-1", onAgentLane, agent({ prompt: brief }));
    let verdict = yield* judge("eval-1", onAgentLane, judged(draft));
    while (!verdict.passed && n < MAX_DRAFTS) {
      n += 1;
      const prompt = `${brief}\n\nYour previous version:\n${draft}\n\nA reviewer sent it back:\n${verdict.note}`;
      draft = yield* step(`draft-${n}`, onAgentLane, agent({ prompt }));
      verdict = yield* judge(`eval-${n}`, onAgentLane, judged(draft));
    }
    // The last verdict still turns the work down, so the run ends as failed, with this draft to read.
    if (!verdict.passed) return draft;

    // Sent back, the agent that wrote this draft is given the note and its own text, and the check runs again.
    yield* humanReview("human-review", { rewindTo: `draft-${n}`, show: draft });

    return yield* step(
      "publish",
      { success: ArtifactSchema },
      command(["tee", "article.md"], { stdin: `${draft}\n` }).pipe(Effect.andThen(publishFile("article.md"))),
    );
  }),
);

export const plugin = definePlugin({
  id: "example",
  name: "Example Reference Factories",
  version: "1.0.0",
  factories: [
    defineFactory({
      id: "example-editorial",
      name: "Editorial Article Factory",
      version: "1.0.0",
      outputType: "text/markdown",
      workflow: article,
      approvalMode: "needs_human_approve",
      autoApproveMinScore: 90,
      rubric: {
        id: "example-editorial-v1",
        name: "Editorial Clarity & Fact Rubric",
        version: "1.0.0",
        passMark: 85,
        criteria: [
          { id: "fact_accuracy", label: "All facts verified", weight: 3, hardBlocker: true },
          { id: "reader_clarity", label: "Clear reader-first explanation", weight: 2, hardBlocker: false },
          { id: "zero_slop", label: "Zero filler or AI slop", weight: 2, hardBlocker: false },
        ],
      },
      arms: [
        {
          id: "arm-example-baseline",
          slug: "concise-baseline",
          status: "active",
          config: { provider: "claude", model: "sonnet", tone: "direct" },
        },
      ],
    }),
  ],
});

export default plugin;
