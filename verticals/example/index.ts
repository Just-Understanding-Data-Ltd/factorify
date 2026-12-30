/**
 * An article, written with Effect's own `effect/workflow`: `Workflow.make`, `Activity`, `DurableDeferred`. What Factorify adds
 * are annotations (`Version`, `Needs`), services (`RunContext`, and the tools inside an activity) and two schemas it acts on
 * (`Verdict`, `Reviewed`). `short-forms.ts` has the same in fewer lines.
 */
import {
  Agent,
  agentThread,
  type AgentThread,
  AgentThreadSchema,
  ArtifactSchema,
  askJudge,
  command,
  defineFactory,
  definePlugin,
  FileOf,
  ForReview,
  Needs,
  publishFile,
  Reviewed,
  RunContext,
  StepError,
  throughAgent,
  Verdict,
  Version,
} from "@factorify/sdk";
import { Effect, Schema } from "effect";
import { LanguageModel } from "effect/ai";
import { Activity, DurableDeferred, Workflow } from "effect/workflow";
import { Facts } from "./facts";
import { articleV1, articleV2 } from "./short-forms";

/** The first draft, and at most two more when the check turns one down. */
const MAX_DRAFTS = 3;

/** Who does the work. They name no provider, so the arm's own answers for all three, or else Claude Code. */
const Researcher = Agent("researcher");
const Writer = Agent("writer", { instructions: "You write articles in Markdown. Answer with the article alone." });
const Critic = Agent("critic");

/** What an arm may vary. */
const Look = { tone: Schema.Literals(["direct", "dry"]) };

export const Article = Workflow.make("example-article", {
  payload: { audience: Schema.optionalKey(Schema.String) },
  // The article, or the text of the last draft when that was turned down.
  success: Schema.Union([FileOf("text/markdown"), Schema.String]),
  error: StepError,
  idempotencyKey: ({ audience }) => audience ?? "anyone",
}).annotate(Version, 3);

const Approval = DurableDeferred.make("human-review", { success: Reviewed });

const research = (title: string) =>
  Activity.make({
    name: "research",
    success: Schema.Struct({ value: Facts, thread: AgentThreadSchema }),
    error: StepError,
    execute: LanguageModel.generateObject({
      prompt: `List the facts a short article titled "${title}" needs. Leave out anything you are unsure of.`,
      schema: Facts,
    }).pipe(
      Effect.flatMap((reply) => {
        const thread = agentThread(reply);
        return thread === undefined
          ? new StepError({ signature: "missing_thread", message: "The agent response did not include a thread" })
          : Effect.succeed({ value: reply.value, thread });
      }),
      throughAgent({ agent: Researcher }),
    ),
  }).annotate(Needs, [Researcher]);

const draft = (n: number, prompt: string, thread?: AgentThread) =>
  Activity.make({
    name: `draft-${n}`,
    success: Schema.Struct({ value: Schema.String, thread: AgentThreadSchema }),
    error: StepError,
    execute: LanguageModel.generateText({ prompt }).pipe(
      Effect.flatMap((reply) => {
        const next = agentThread(reply);
        return next === undefined
          ? new StepError({ signature: "missing_thread", message: "The agent response did not include a thread" })
          : Effect.succeed({ value: reply.text, thread: next });
      }),
      throughAgent(thread ? { thread } : { agent: Writer }),
    ),
  }).annotate(Needs, [Writer]);

/** The critic is given the criteria of the factory's rubric and judges each, and the score is calculated from that. */
const check = (n: number, work: string) =>
  Activity.make({
    name: `eval-${n}`,
    success: Verdict,
    error: StepError,
    execute: askJudge({ agent: Critic, by: "criterion", prompt: `Judge the article against its facts.\n\n${work}` }),
  }).annotate(Needs, [Critic]);

const publish = (text: string) =>
  Activity.make({
    name: "publish",
    success: ArtifactSchema,
    error: StepError,
    execute: command(["tee", "article.md"], { stdin: `${text}\n` }).pipe(Effect.andThen(publishFile("article.md"))),
  });

/** Research, write, have it judged, wait for a person, publish. */
export const ArticleLive = Article.toLayer(
  Effect.fnUntraced(function* ({ audience }) {
    const { title, settings } = yield* RunContext;
    const { tone } = yield* settings(Look);

    const found = yield* research(title);
    const facts = found.value.facts.join("\n");
    const work = (text: string) => `Facts:\n${facts}\n\nArticle:\n${text}`;

    const readers = audience === undefined ? "" : ` for ${audience}`;
    let n = 1;
    let written = yield* draft(1, `Write a ${tone} 300-word article${readers} titled "${title}" from these facts only:\n\n${facts}`);
    let verdict = yield* check(n, work(written.value));
    while (!verdict.passed && n < MAX_DRAFTS) {
      n += 1;
      // The same conversation, so the writer still has the facts and its last version.
      written = yield* draft(n, `A reviewer sent your article back. Write it again with this changed:\n${verdict.note}`, written.thread);
      verdict = yield* check(n, work(written.value));
    }
    // The last verdict still turns the work down, so the run ends as failed, with this draft to read.
    if (!verdict.passed) return written.value;

    // Sent back, the agent that wrote this draft is given the note and its own text, and the check runs again.
    yield* DurableDeferred.await(Approval).pipe(Effect.provideService(ForReview, { rewindTo: `draft-${n}`, show: written.value }));

    return yield* publish(written.value);
  }),
);

export const editorial = defineFactory({
  // The ids here are those that its runs and results had before ids could be left out. A factory of your own needs none.
  id: "example-editorial",
  workflow: Article,
  layer: ArticleLive,
  agents: [Researcher, Writer, Critic],
  settings: Look,
  // Runs made with an earlier version finish as they began. Remove these when they have all ended.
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
