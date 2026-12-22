import { Agent, agent, ArtifactSchema, command, defineFactory, definePlugin, humanReview, judge, publishFile, type RunInfo, step, workflow } from "@tx-agent-kit/sdk";
import { Effect, Schema } from "effect";

/** The first draft, and at most two more when the check turns one down. */
const MAX_DRAFTS = 3;

/**
 * Who does the work. They name no provider, so the arm's `provider` answers for all three. Give one an
 * `instanceId` to use another, or let an arm change its settings: `agents: { critic: { reasoning: "high" } }`.
 */
const Researcher = Agent("researcher");
const Writer = Agent("writer", { instructions: "You write articles in Markdown. Answer with the article alone." });
const Critic = Agent("critic");

const Facts = Schema.Struct({ facts: Schema.Array(Schema.String) });

/** Judges an article, given with its facts, in a step of this name. */
type Check = (name: string, work: string, run: RunInfo) => ReturnType<typeof judge>;

/** Research, write, have it judged, wait for a person, publish. The title is all it needs, so it asks for no input. */
const articleWith = (version: number, judged: Check) => workflow("example-article", { version, input: Schema.Struct({}) }, (_input, run) =>
  Effect.gen(function* () {
    const found = yield* agent("research", {
      agent: Researcher,
      prompt: `List the facts a short article titled "${run.title}" needs. Leave out anything you are unsure of.`,
      returns: Facts,
    });
    const facts = found.value.facts.join("\n");

    const check = (n: number, text: string) => judged(`eval-${n}`, `Facts:\n${facts}\n\nArticle:\n${text}`, run);

    const tone = typeof run.arm["tone"] === "string" ? run.arm["tone"] : "direct";
    let n = 1;
    let draft = yield* agent("draft-1", { agent: Writer, prompt: `Write a ${tone} 300-word article titled "${run.title}" from these facts only:\n\n${facts}` });
    let verdict = yield* check(n, draft.value);
    while (!verdict.passed && n < MAX_DRAFTS) {
      n += 1;
      // The same conversation, so the writer still has the facts and its last version.
      draft = yield* agent(`draft-${n}`, { thread: draft.thread, prompt: `A reviewer sent your article back. Write it again with this changed:\n${verdict.note}` });
      verdict = yield* check(n, draft.value);
    }
    // The last verdict still turns the work down, so the run ends as failed, with this draft to read.
    if (!verdict.passed) return draft.value;

    // Sent back, the agent that wrote this draft is given the note and its own text, and the check runs again.
    yield* humanReview("human-review", { rewindTo: `draft-${n}`, show: draft.value });

    return yield* step(
      "publish",
      { success: ArtifactSchema },
      command(["tee", "article.md"], { stdin: `${draft.value}\n` }).pipe(Effect.andThen(publishFile("article.md"))),
    );
  }),
);

/** The critic judges each criterion of the rubric below, and the score is calculated from that. */
export const article = articleWith(2, (name, work) => judge(name, { agent: Critic, by: "criterion", prompt: `Judge the article against its facts.\n\n${work}` }));

/** Runs made before version 2 finish as they began, with one score from the critic. Remove it when they have all ended. */
export const articleV1 = articleWith(1, (name, work, run) =>
  judge(name, { agent: Critic, prompt: `Judge the article against these criteria: ${run.rubric ?? ""}\n\n${work}` }),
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
      previousWorkflows: [articleV1],
      agents: [Researcher, Writer, Critic],
      // Does nothing until [gepa] is enabled in config.toml.
      improve: { agents: ["writer"], keep: ["Answer with the article alone, in Markdown"] },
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
