import { Agent, agent, ArtifactSchema, command, defineFactory, definePlugin, FileOf, humanReview, judge, publishFile, type RunInfo, step, workflow } from "@factorify/sdk";
import { Effect, Schema } from "effect";
import { Facts } from "./facts";

/** The first draft, and at most two more when the check turns one down. */
const MAX_DRAFTS = 3;

/** Who does the work. They name no provider, so the arm's own answers for all three, or else Claude Code. */
const Researcher = Agent("researcher");
const Writer = Agent("writer", { instructions: "You write articles in Markdown. Answer with the article alone." });
const Critic = Agent("critic");

interface Brief {
  readonly title: string;
  readonly audience?: string | undefined;
  readonly tone: string;
}
/** Judges an article, given with its facts, in a step of this name. */
type Check = (name: string, work: string) => ReturnType<typeof judge>;

/** Research, write, have it judged, wait for a person, publish. */
const written = ({ title, audience, tone }: Brief, judged: Check) =>
  Effect.gen(function* () {
    const found = yield* agent("research", {
      agent: Researcher,
      prompt: `List the facts a short article titled "${title}" needs. Leave out anything you are unsure of.`,
      returns: Facts,
    });
    const facts = found.value.facts.join("\n");

    const check = (n: number, text: string) => judged(`eval-${n}`, `Facts:\n${facts}\n\nArticle:\n${text}`);

    const readers = audience === undefined ? "" : ` for ${audience}`;
    let n = 1;
    let draft = yield* agent("draft-1", { agent: Writer, prompt: `Write a ${tone} 300-word article${readers} titled "${title}" from these facts only:\n\n${facts}` });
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
  });

/** The critic is given the criteria of the factory's rubric and judges each, and the score is calculated from that. */
const byCriterion: Check = (name, work) => judge(name, { agent: Critic, by: "criterion", prompt: `Judge the article against its facts.\n\n${work}` });

export const article = workflow(
  "example-article",
  {
    version: 3,
    input: Schema.Struct({ audience: Schema.optionalKey(Schema.String) }),
    // The article, or the text of the last draft when that was turned down.
    output: Schema.Union([FileOf("text/markdown"), Schema.String]),
    agents: [Researcher, Writer, Critic],
    // What an arm may vary. The code finds it in `run.settings`.
    settings: { tone: Schema.Literals(["direct", "dry"]) },
  },
  ({ audience }, run) => written({ title: run.title, audience, tone: run.settings.tone }, byCriterion),
);

/** Runs made with an earlier version finish as they began. Remove these when they have all ended. */
const before = ({ title, arm }: RunInfo): Brief => ({ title, tone: typeof arm["tone"] === "string" ? arm["tone"] : "direct" });
export const articleV2 = workflow("example-article", { version: 2, input: Schema.Struct({}) }, (_input, run) => written(before(run), byCriterion));
/** One score from the critic, who is given the criteria as text. */
export const articleV1 = workflow("example-article", { version: 1, input: Schema.Struct({}) }, (_input, run) =>
  written(before(run), (name, work) => judge(name, { agent: Critic, prompt: `Judge the article against these criteria: ${run.rubric ?? ""}\n\n${work}` })),
);

export const editorial = defineFactory({
  // The ids here are those that its runs and results had before ids could be left out. A factory of your own needs none.
  id: "example-editorial",
  workflow: article,
  previousWorkflows: [articleV2, articleV1],
  rubric: {
    id: "example-editorial-v1",
    passMark: 85,
    criteria: {
      fact_accuracy: { label: "All facts verified", weight: 3, blocker: true },
      reader_clarity: { label: "Clear reader-first explanation", weight: 2 },
      zero_slop: { label: "Zero filler or AI slop", weight: 2 },
    },
  },
  arms: {
    "concise-baseline": { id: "arm-example-baseline", settings: { tone: "direct" }, model: "sonnet" },
    dry: { settings: { tone: "dry" }, model: "sonnet", agents: { writer: { reasoning: "high" } } },
  },
  // Does nothing until [gepa] is enabled in config.toml.
  improve: { agents: ["writer"], keep: ["Answer with the article alone, in Markdown"] },
});

export default definePlugin({ id: "example", name: "Example Reference Factories", factories: [editorial] });
