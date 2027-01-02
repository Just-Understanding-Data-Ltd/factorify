# Writing workflows

A *workflow* is one of [Effect](https://effect.website)'s own: `Workflow.make` says what it takes and answers, and `toLayer` gives it its code. Each item you queue is a *run* of it. What a named *activity* does is saved, so a run survives crashes, long waits and a move to another machine.

Factorify carries out what `effect/workflow` has, with [a few differences](#what-differs-from-effects-own-engine). It adds only what that has no idea of: agents, GPUs, judges, reviews by people, and variants that compete.

## The smallest factory

```ts
// verticals/notes/index.ts
import { agent, defineFactory, definePlugin, StepFailed } from "@factorify/sdk";
import { Effect, Schema } from "effect";
import { Workflow } from "effect/workflow";

export const Note = Workflow.make("note", {
  payload: { topic: Schema.String },
  success: Schema.String,
  error: StepFailed,
  idempotencyKey: ({ topic }) => topic,
});

const NoteLive = Note.toLayer(
  Effect.fnUntraced(function* ({ topic }) {
    const facts = yield* agent("facts", { prompt: `List five facts about ${topic}.` });
    const text = yield* agent("write", { prompt: `Write a short note from these facts only:\n${facts.value}` });
    return text.value;
  }),
);

export const notes = defineFactory({ workflow: Note, layer: NoteLive });

export default definePlugin({ id: "notes", factories: [notes] });
```

`agent` makes an Activity that asks an agent. [Activities](#activities) shows one written out.

`pnpm factorify verticals` loads your verticals and says what is wrong with them. Then restart the control plane and the worker, and queue a run. `payloadJson` is the workflow's `payload`:

```sh
pnpm factorify cp queues.push --queueId default \
  --json '{"factoryId":"note","items":[{"title":"Tides","payloadJson":"{\"topic\":\"tides\"}"}]}'
```

When the workflow cannot read the input of one item, the whole push is refused, and the answer names the item and what is wrong with it. `pnpm factorify cp factories.get --factoryId note` says what a factory takes, with its arms and its rubric; an agent has the same as the MCP tool `factories_get`. Send a long id as text: JSON changes the last digits of a whole number above 9007199254740991.

An item with the title and the input of an earlier run of the factory is skipped, and `duplicateRunIds` names that run. It is queued again when that run failed, timed out, was cancelled or was terminated, or when you name an arm that has not made it yet.

Runs of one queue go in order of priority and then of age, whichever factory they are of. Give a large batch a queue of its own, or low priority, so that it does not hold up other work.

### Workflows that you already have

A workflow written for `effect/workflow` goes in as it is, its layer with the services it uses:

```ts
export const welcome = defineFactory({ workflow: WelcomeEmail, layer: WelcomeEmailLive.pipe(Layer.provide(Mailbox.layer)) });
```

A workflow that it executes gets a factory of its own in the same way: the child is found by its workflow's name. The runs then survive crashes and show in the workbench, and you can add the rest when you want it: `.annotate(Needs, ["gpu"])` on an activity that needs the GPU or an agent, a review, a judge, arms. Look through [what differs from Effect's own engine](#what-differs-from-effects-own-engine) first. The tests that you have of it [go on working](#testing-without-a-server).

## A whole factory

```ts
const [Writer, Critic] = [Agent("writer", { instructions: "Write plainly." }), Agent("critic")];
const Look = { tone: Schema.Literals(["direct", "dry"]) }; // what an arm may vary

export const Article = Workflow.make("article", {
  payload: { audience: Schema.optionalKey(Schema.String) },
  success: Schema.String,
  error: StepFailed,
  idempotencyKey: ({ audience }) => audience ?? "",
}).annotate(Version, 2);

const ArticleLive = Article.toLayer(
  Effect.fnUntraced(function* ({ audience }) {
    const { title, settings } = yield* RunContext;
    const { tone } = yield* settings(Look);
    return yield* write(title, tone, audience);
  }),
);

export const editorial = defineFactory({
  workflow: Article,
  layer: ArticleLive,
  agents: [Writer, Critic],
  settings: Look,
  approval: { from: 90 },
  rubric: {
    passMark: 85,
    criteria: {
      facts: { label: "Every fact is verified", weight: 3, blocker: true },
      clarity: { label: "A newcomer can follow it" },
    },
  },
  arms: {
    direct: { settings: { tone: "direct" }, model: "sonnet" },
    dry: { settings: { tone: "dry" }, agents: { writer: { model: "opus", reasoning: "high" } } },
  },
});
```

An agent, a setting or an arm that is not there does not compile. Your editor says of each field what it does, and what happens without it. What you write of a field of the `payload` or of a setting, with `.annotate({ description: "…" })`, is in the workbench's forms and in `factories.get`.

- **An arm** is one way of doing the work, and the bandit sends more runs to the arms that do better. Each still gets at least a tenth of the last 100 runs, so a new one is tried at once. With [pacing switched on](SETTINGS.md#making-the-limits-of-your-agents-last), what is left of each agent's limits counts as well. An arm sets each of the factory's `settings`, and may leave out one with a default: `Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("direct")))`. `provider`, `model`, `reasoning` and `fallbacks` are for agents that name none, and `agents` changes single ones.
- **A stored arm** keeps its settings, since results were counted for them: to change them, name another arm. Only its [fallbacks](#when-a-model-has-no-room-left) follow the code. One that you take out of the code still gets runs until you retire it: `pnpm factorify cp bandits.setArmStatus --armId article-dry --status retired`.
- **The id** of a factory is its workflow's name, and an arm's is `<factory>-<arm>`. Runs, schedules, webhooks and the review page belong to these, so give an `id` when you rename the workflow or use it in a second factory.
- **What comes out** is Markdown, unless the workflow's `success` says otherwise: `TextOf("text/csv")`, `FileOf("video/mp4")`, or the schema of the data that a parent run gets.
- **`layer`** is the code with the services that it uses: `ArticleLive.pipe(Layer.provide(Library.layer))`. A worker builds each layer once, for all its runs, and the control plane never does. While one cannot be built, its workflow is not offered and the worker tries again: `pnpm factorify diagnose` says why.

## Activities

Everything that takes time, costs money or could come out differently the next time is done in an activity. The workbench, and the rest of this page, also call one a *step*:

```ts
import { command, Needs, StepError } from "@factorify/sdk";
import { Activity } from "effect/workflow";

const lines = yield* Activity.make({
  name: "count",
  success: Schema.Number,
  error: StepError,
  execute: Effect.map(command(["./count.sh", file]), Number),
}).annotate(Needs, ["gpu:light"]);
```

- **`name`** is unique in a run. In a loop, number it: `draft-1`, `draft-2`.
- **`success`** is the schema of the value. Put anything over 1,048,576 characters in a [file](#files).
- **`error`** is what `execute` may fail with. `command`, `askAgent` and `publishFile` fail with a `StepError`. Add your own as `Schema.Union([StepError, SoldOut])`, and catch it by its tag. `Effect.catchCause(asStepError)` makes a `StepError` of any failure. What the platform fails it with, such as `worker_lost`, is a `StepError` too, and fails the run when `error` leaves that out.
- **`Needs`** names the [worker queues](SETTINGS.md#worker-queues) the activity takes room in, and the [agents](#agents) it asks. A run goes to a worker that has them.
- **`execute`** is any Effect. `command(["ffmpeg", "-i", "in.mp4", "out.mp4"])` runs a program and answers with what it printed, and `publishFile("out.mp4")` publishes a file, and `storeFolder({ folder, as, thenRemove })` keeps a [folder of the machine](#folders-of-the-machine) in the bucket. In your own, `StepContext` gives `tools`, `addCost`, `feedback`, `idempotencyKey` and `startedBefore`. A function that is used outside a layer as well gets them with `inStep(work)`.
- **A command that buys something** prints a JSON object with `costMillicents`, in thousandths of a cent. Name the provider it pays, as in `command(["./buy.sh"], { spends: "voice-shop" })`, and it is not started once the run has reached a spend limit, or when `allowed_billed_providers` leaves that provider out. Without `spends`, its cost counts but nothing stops it.
- **Time:** an activity may take 24 hours, a command or a media job in it 1 hour and an agent 15 minutes, unless you give the call a `timeoutSec`. For less, put `Effect.timeout` into `execute`. Give a call to a service a short one, or a service that never answers holds the run all day.
- **What a file of media is** tells `probeMedia({ path })` of `@factorify/sdk/media-probe`: whether it is a video, a sound or a picture, its picture (width, height, frames per second, codec, seconds) and its sound (codec, sample rate, channels, seconds) apart, and its length as the file says it (`seconds`) and to hundredths (`roundedSeconds`). What could not be learnt is `null`, never 0. A file that cannot be read fails with `MediaUnreadable`, whose `reason` says why. With `containers: ["mov", "wav"]` ffprobe opens nothing else, which a step needs whenever somebody else names the file, and `timeoutSec` is how long it may take. The step needs ffprobe on its machine. Outside a step, `probeMediaWith(run)` asks the same with your own way of running a program.
- **A program that hangs** is stopped long before that: when it has printed nothing for 20 minutes, and it and all that it started have computed next to nothing. The command fails with `command_hung` and may be tried again, unless it names whom it pays. `hung_after_min` under `[workers]` in `config.toml` sets the time for all programs and agents. A program that waits in silence for something done elsewhere, such as a render on another machine, needs `command([...], { hungAfterSec: 0 })`. For one that you start yourself, `makeHangWatch(pid)` of `@factorify/sdk/programs` tells you when it has hung.

An activity never goes inside another. It can wait with a `DurableClock.sleep` or the `execute` of another workflow, as in Effect: it then stops and gives up its room, and **is done again from its start** when that has ended. So have it wait before it buys or sends anything, or let the workflow wait between two activities.

To do several at once, use Effect's own concurrency:

```ts
const drafts = yield* Effect.forEach([1, 2, 3], (n) => agent(`draft-${n}`, { prompt: `Version ${n}` }), { concurrency: 3 });
```

### Short forms

These write the most common ones for you. Each is what stands beside it, so both can be mixed in one workflow, and whatever Effect has for an Activity works on them too:

| Short form | Written out |
| --- | --- |
| `step(name, { needs, success, timeout }, work)` | `Activity.make({ name, success, error: StepFailed, execute: work }).annotate(Needs, needs)` |
| [`agent(name, { agent, prompt })`](#agents) | an activity with `askAgent({ agent, prompt })`, annotated with `Needs` |
| [`judge(name, { agent, prompt })`](#judging) | an activity with `askJudge({ agent, prompt })`, whose `success` is `Verdict` |
| [`generate(name, { model, prompt })`](#images-video-and-sound) | an activity with `generateMedia({ model, prompt })` |
| [`humanReview(name, { show })`](#asking-a-person) | awaits a `DurableDeferred` whose `success` is `Reviewed` |
| [`waitForSignal(name, schema)`](#waiting) | awaits a `DurableDeferred` with that `success` |
| [`sleep(name, duration)`](#waiting) | `DurableClock.sleep({ name, duration })` |
| [`runChild(name, factory, { input })`](#child-runs) | `Child.execute(payload)` |
| [`iterate({ minSteps, maxSteps, minDurationSec, maxDurationSec, start, steer, next })`](#iterating-with-minsteps-maxsteps-and-time-budgets) | replay-safe workflow loop with step/time bounds and prompt steering (`timed` measures `workedSec` inside an activity) |
| `workflow(name, { version, input, output, agents, settings }, code)` | `Workflow.make` and `toLayer` in one. The factory then needs no `layer` |

They fail with `StepFailed`, which has the `step`, a `signature` and a `message`. The `timeout` of a step stops its work and tries it again. The agents, commands and media jobs in it may take what is left of it, or their own `timeoutSec` when that is shorter. Three things that run out of time are not tried again: an agent that a key pays for, a command that names whom it pays, and a command that ran out of its own `timeoutSec`, or of the hour it has without a `timeout`.

### Long work in parts

Make each part in a step of its own that also checks it. A bad part is then made again before anything builds on it, and a reviewer can send back one part.

```ts
const clips: Array<Artifact> = [];
for (const [i, scene] of scenes.entries()) {
  const shoot = (take: number) => step(`clip-${i + 1}-take-${take}`, { needs: ["gpu:heavy"], success: Clip }, filmAndCheck(scene, take));
  let clip = yield* shoot(1);
  for (let take = 2; take <= 3 && !clip.isGood; take++) clip = yield* shoot(take);
  clips.push(clip.file);
}
```

A run may have 5,000 steps, waits and notes, whose results take 50 MiB together, and fails at the next one. Give a loop an end, and do longer work in child runs.

### Iterating with minSteps, maxSteps and time budgets

Use `iterate` from `@factorify/sdk` to wrap any workflow loop (revising a script, building a 3D world, or rendering, reviewing and mending a video) with `minSteps`, `maxSteps`, `minDurationSec` and `maxDurationSec`. Keep the loop in the workflow itself instead of baking it into an agent primitive:

- `start()` runs iteration 1 (initial prompt on a fresh agent thread).
- Whenever an iteration returns `done: true` before `minSteps` or `minDurationSec` is met (or returns `done: false`), `iterate` calls `steer({ step, nextStep, state, elapsedSec, reason })` and passes the returned `prompt` into `next({ step, state, elapsedSec, prompt })` so you can reprompt the same agent `thread` and steer the conversation.
- Use `timed(effect)` inside your activity to measure active seconds with Effect's `Clock` (replay-safe and compatible with `TestClock`) and return `workedSec` in the activity's output. Never read the wall clock between activities.

#### Example 1: Enforce `minSteps` and `maxSteps` while steering the same agent thread

```ts
import { Agent, agentThread, AgentThreadSchema, iterate, Needs, StepError, throughAgent, timed } from "@factorify/sdk";
import { Effect, Schema } from "effect";
import { LanguageModel } from "effect/ai";
import { Activity } from "effect/workflow";

const Writer = Agent("writer", { instructions: "Write sharp, high-stakes scripts." });
const DraftTurn = Schema.Struct({
  script: Schema.String,
  thread: Schema.UndefinedOr(AgentThreadSchema),
  workedSec: Schema.Finite,
});

const askWriter = (step: number, prompt: string, who: Parameters<typeof throughAgent>[0]) =>
  Activity.make({
    name: `script-pass-${step}`,
    success: DraftTurn,
    error: StepError,
    execute: timed(LanguageModel.generateText({ prompt }).pipe(throughAgent(who))).pipe(
      Effect.map(({ value, workedSec }) => ({
        script: value.text,
        thread: agentThread(value),
        workedSec,
      })),
    ),
  })
    .annotate(Needs, [Writer])
    .pipe(
      Effect.map((turn) => ({
        state: turn,
        workedSec: turn.workedSec,
        // Even if a quick check returns done: true on pass 1, minSteps: 3 keeps steering the thread.
        done: turn.script.length > 400,
      })),
    );

const refined = yield* iterate({
  minSteps: 3,
  maxSteps: 8,
  start: () => askWriter(1, `Write a 2-minute script from this brief:\n${brief}`, { agent: Writer }),
  steer: ({ step, reason }) =>
    reason === "min_steps"
      ? `Pass ${step} finished too early. Attack your weakest scene, raise the stakes, and rewrite the full script.`
      : "Tighten the pacing and make the twist hit harder.",
  next: ({ step, state, prompt }) =>
    askWriter(step, prompt, state.thread ? { thread: state.thread } : { agent: Writer }),
});
```

#### Example 2: Time-bounded refinement (`minDurationSec` / `maxDurationSec`)

```ts
// Refine a script for at least 30 minutes of active work (reprompting the same thread whenever it finishes early).
const scriptResult = yield* iterate({
  minSteps: 2,
  maxSteps: 40,
  minDurationSec: 30 * 60,
  start: () => runScriptTurn(1, initialBrief),
  steer: ({ elapsedSec, reason }) =>
    reason === "min_duration"
      ? `You finished after ${Math.floor(elapsedSec / 60)} minutes, and we refine for at least 30. Go back in, find every flat beat, and rewrite.`
      : "Attack your own latest changes and improve again.",
  next: ({ step, state, prompt }) => runScriptTurn(step, prompt, state),
});

// Build and refine a world or rendered video up to a 2.5-hour active budget (stopping only once time or maxSteps is reached).
const videoResult = yield* iterate({
  minSteps: 2,
  maxSteps: 16,
  maxDurationSec: 150 * 60,
  start: () => renderAndReviewStep(1, initialBoard),
  steer: ({ state }) => `Fix these reviewer notes on the same board thread:\n${state.reviewNotes}`,
  next: ({ step, state, prompt }) =>
    Effect.gen(function* () {
      const mended = yield* mendBoardStep(step, state, prompt);
      const rendered = yield* renderAndReviewStep(step, mended);
      return {
        state: rendered,
        workedSec: mended.workedSec + rendered.workedSec,
        done: false,
      };
    }),
});
```

### Code between activities runs again

As in Effect, your code runs from the top after every wait, retry or crash. Finished activities answer with what was saved, but the code between them runs again, so it must do the same each time. **Do these only inside an activity:** read the clock, a file, a setting or the network, use randomness, write or send anything, spend money.

### Not doing things twice

An activity that fails or was under way in a crash is done again as a whole. Give each paid or visible call one of its own, and pass on `idempotencyKey` so that the service can tell a repeat. `generate` does this for you.

The key stays the same when a reviewer sends the run back, so that a payment in a later step is not made twice. Where the step should then do new work, add a hash of what you send, and of the `feedback`, which only the step that was sent back gets:

```ts
const key = `${idempotencyKey}/${createHash("sha256").update(JSON.stringify([order, feedback ?? null])).digest("hex")}`;
```

## Agents

```ts
const Writer = Agent("writer", { instanceId: "claude", model: "opus", reasoning: "high", instructions: "Write plainly." });
const Facts = Schema.Struct({ facts: Schema.Array(Schema.String) });

const found = yield* agent("research", { prompt: `Facts about ${topic}`, returns: Facts });
const draft = yield* agent("draft", { agent: Writer, prompt: `Write from: ${found.value.facts.join("; ")}` });
const fixed = yield* agent("fix", { thread: draft.thread, prompt: "Shorten it." });
```

- **`value`** is text, or typed data when you give a schema as `returns`. Claude Code and Antigravity mend an answer that does not fit before they give it, when the schema is an object without tuples.
- **`thread`** is the conversation up to that answer. Pass it to a later step to carry on.

Inside an activity with more to do, `askAgent` does the same without a name:

```ts
Activity.make({
  name: "draft",
  success: Schema.Struct({ value: Schema.String, thread: AgentThreadSchema }),
  error: StepError,
  execute: askAgent({ agent: Writer, prompt }),
}).annotate(Needs, [Writer]);
```

`Needs` must name the agent, so that the run goes to a worker that has it and has room for it. A test fails without that.

### Asking through effect/ai

Use standard `effect/ai` (`LanguageModel`, `Tool`, `Toolkit`, `Chat`) to ask an agent inside any activity. `throughAgent` and `agentModel` wire Factorify's OAuth sign-ins and API-key providers, arm settings, fallbacks, reserves and journal right into Effect's `LanguageModel` service:

```ts
import { Agent, agentThread, Needs, StepError, throughAgent } from "@factorify/sdk";
import { Effect, Schema } from "effect";
import { LanguageModel, Tool, Toolkit } from "effect/ai";
import { Activity } from "effect/workflow";

const LookUp = Tool.make("look_up_price", {
  description: "The price of a product",
  parameters: Schema.Struct({ sku: Schema.String }),
  success: Schema.String,
});
const Prices = Toolkit.make(LookUp);

const facts = yield* Activity.make({
  name: "research",
  success: Facts,
  error: StepError,
  execute: Effect.gen(function* () {
    const handlers = yield* Prices.toHandlers({ look_up_price: ({ sku }) => prices.find(sku) });
    return yield* LanguageModel.generateObject({ prompt, schema: Facts, toolkit: Prices }).pipe(
      Effect.map(({ value }) => value),
      Effect.provide(handlers),
      throughAgent({ agent: Researcher }),
    );
  }),
}).annotate(Needs, [Researcher]);
```

- **Plug-and-play `Layer`:** `agentModel({ agent: Researcher })` is an ordinary `Layer<LanguageModel.LanguageModel, never, StepContext>`, so any Effect program written against `LanguageModel` can switch between Factorify's OAuth/API-key providers and any other `effect/ai` provider (such as `@effect/ai-openai`, `@effect/ai-anthropic`, or a test fake).
- **The prompt** is text, pictures and files. What the system says goes before the question, and a prompt with a conversation tells the agent what was said before. A picture or a file is put in the folder the agent works in, under `attached/`, and the agent is told to open it, so the workflow's layer needs a `FileSystem` for that. One that is given as an address stays on the web. An agent that has no folder, such as `openai-compat`, cannot open them.
- **Toolkits** from `effect/ai` (`Tool.make`, `Toolkit.make`, `Toolkit.merge`, `toolkit.toLayer(...)`) work directly on `LanguageModel.generateText`, `LanguageModel.generateObject`, `LanguageModel.streamText`, and `Chat`. Handlers run inside the agent's turn with `Scope` cleanup, and errors or defects are reported back to the agent so the turn continues. Respects `toolChoice` (`"none"`, `{ oneOf }`, `{ tool }`).
- **Continuing a conversation:** `agentThread(response)` reads the provider's `AgentThread` from a `LanguageModel` response so a later step can continue the same native session with `throughAgent({ thread })`.
- **Fallback-aware prompts/toolkits:** Pass a function to `throughAgent` (`throughAgent({ agent: Artist })((who) => LanguageModel.generateObject(...))`) when a fallback needs a different prompt or toolkit.
- **A failure** is an `AiError` to the code inside, by its kind: `RateLimitError`, `AuthenticationError` and so on. `throughAgent` (and `step` / `asStepError`) maps it back to `StepError`, so it waits for room and is tried again as any step is.
- **A stream** has the whole answer once the agent gave it.

### Whose account answers

`instanceId` is a provider on the workbench's Providers page, each with a login of its own. The built-in ones are `claude`, `codex`, `pi`, `opencode`, `agy` (Antigravity), `cursor`, `kiro`, `openai-compat` and `t3`. `model`, `reasoning` and the model's other `options` can be set on the step, by the arm, or on the agent, and the first of these that says so decides. A setting that the model does not have fails the step before anything is spent, and the message says what it takes.

### When a model has no room left

Name who answers instead, on the agent, the arm or the step:

```ts
const Critic = Agent("critic", { instanceId: "claude", model: "opus", fallbacks: [{ instanceId: "codex", model: "gpt-5.5" }] });
```

- **When.** The provider says that its limit is used up, or its login has ended. While [pacing is switched on](SETTINGS.md#making-the-limits-of-your-agents-last), a provider that is down to [its reserve](SETTINGS.md#making-the-limits-of-your-agents-last) also hands straight over to a fallback with room above its own reserve, without starting the first one. Any other failure stays a failure. When no fallback can answer either, the step waits for the first one's room, as it does without fallbacks. A provider with [`stop_at_reserve`](SETTINGS.md#making-the-limits-of-your-agents-last) is never asked at its reserve, so the step waits then too.
- **Whom to name.** Only models that can do the same work: one that cannot watch a film is no fallback for one that judges it. Nobody stands in unless you name them.
- **Which ones count.** Fallbacks belong to a model, so they go with whoever names it: an arm that sets another model sets its own, beside `provider` and `model` or for a single agent.
- **Tools and prompt.** Where a fallback takes no tools, or has to be told something else, give `prompt` and `tools` as functions of who answers: `prompt: ({ instanceId }) => …`.
- **What is kept.** A run's `answered_by_json` lists who was to answer, who did, and why (`fellBack`, `because`), and its page says so. Such a run says nothing of what its arm chose, so it counts for an extra arm: the same one with the models that stood in, such as `dry+codex/gpt-5.5`, with its own runs, results and cost under Bandits. The run keeps the arm that was chosen for it (`arm_id`) and the one that it counts for (`counted_arm_id`). Factorify makes that arm with the first such run and gives it to none by itself. Make it active to have it tried like any other. Do not make an arm only to get past a limit.
- **What a run was set up with.** The input of every run has `agents`: the model of each agent under the run's arm, with its settings and its fallbacks, as they were when the run was made. `runs.get` answers with it as `agents`, and with who did answer as `answers`, each by a schema.

### Agents you run in T3 Code

[T3 Code](https://github.com/pingdotgg/t3code) can run the agent on the logins it has. It must run on the worker's machine. Name one of its provider instances and a model:

```ts
const Reviewer = Agent("reviewer", { type: "t3", instanceId: "codex", model: "gpt-5.5" });
```

Each conversation is a thread that you can watch in T3. An agent that asks for an approval is stopped and the step fails. T3 reports no tokens or cost, and lists its models after the first turn.

### Tools of your own

Define tools with standard `effect/ai` `Tool.make` and `Toolkit.make`, provide their handlers with `toolkit.toLayer(...)`, and pass `toolkit` directly to `LanguageModel.generateText`, `LanguageModel.generateObject`, `LanguageModel.streamText`, or `Chat`:

```ts
const LookUpPrice = Tool.make("look_up_price", {
  description: "The price of a product",
  parameters: Schema.Struct({ sku: Schema.String }),
  success: Schema.String,
  dependencies: [StepContext],
});
const Prices = Toolkit.make(LookUpPrice);

const handlers = yield* Prices.toHandlers({ look_up_price: ({ sku }) => prices.find(sku) });
const reply = yield* LanguageModel.generateText({
  prompt: "Write an offer for A1.",
  toolkit: Prices,
}).pipe(Effect.provide(handlers), throughAgent({ agent: Writer }));
```

To attach default tools to an `Agent` (such as a factory supervisor), pass `toolkit` and `handlers` to `Agent("keeper", { toolkit: KeeperTools, handlers: { ... } })`.

A handler may use `StepContext` and `Scope`. When it fails, the agent is told why and goes on. A step that is tried again may call a tool twice. Every call within a step sees the same `idempotencyKey`, so add what was asked for: `${idempotencyKey}/${sku}`.

Every agent takes tools. In Cursor and T3 Code it asks for each call in a message and is told the answer in the next one, so a thread in T3 shows both. There, and with a service that speaks OpenAI's API, it may ask 300 times before the step fails. Cursor and Kiro have only been tried with a stand-in for the real agent.

### Better instructions by themselves

```ts
improve: { agents: ["writer"], keep: ["Answer in Markdown"], learnFrom: { by: "reward", minRuns: 20 } },
```

With [GEPA switched on](SETTINGS.md#better-instructions-gepa), an agent reads runs that were judged too low, sent back or marked bad, and proposes better `instructions` for these agents as a new candidate arm. With `learnFrom`, for a factory whose [`reward`](#rewarding-what-happened-afterwards) has metrics, it compares the runs of an arm that earned least with those that earned most: the `worst` and the `best` quarter, once `minRuns` (20) runs have all their metrics.

## Judging

`judge` is a step that answers with `score` (0 to 100), `blockers`, `note` and `passed`: whether the score reaches the pass mark, which is 85 when the factory has no rubric, and nothing blocks. Rework is a loop:

```ts
let draft = yield* agent("draft-1", { agent: Writer, prompt: brief });
let verdict = yield* judge("judge-1", { agent: Critic, prompt: draft.value });
for (let n = 2; n <= 3 && !verdict.passed; n++) {
  draft = yield* agent(`draft-${n}`, { thread: draft.thread, prompt: `Change this:\n${verdict.note}` });
  verdict = yield* judge(`judge-${n}`, { agent: Critic, prompt: draft.value });
}
```

Written out, it is an activity whose `success` is `Verdict`, with `askJudge` in its `execute`. That schema is what makes the verdict count for the run.

To judge with code, give a handler that answers with `{ score, blockers?, problems? }`: `judge("links", { handler: command(["check-links", "article.md"]) })`. When the last verdict turned the work down and nobody approved it since, the run ends as failed.

### By criterion

With `by: "criterion"` the judge scores each criterion of the rubric and says what decided it. The total is calculated from their weights, and a failed `blocker` blocks. The agent is told the criteria, so leave them out of the prompt.

Code is given the criteria themselves, the same object that the rubric has:

```ts
const criteria = { length: { label: "300 words at most", blocker: true }, links: { label: "Every link works" } } satisfies Criteria;

yield* judge("checks", { by: criteria, handler: Effect.map(readPage, (page) => ({ length: { passed: page.words <= 300 }, links: { passed: page.dead === 0, evidence: page.report } })) });
```

A judge that gives one score never sees the criteria, so its factory has a pass mark alone: `rubric: { passMark: 85 }`.

## Asking a person

```ts
const Approval = DurableDeferred.make("approve", { success: Reviewed });

yield* DurableDeferred.await(Approval).pipe(Effect.provideService(ForReview, { rewindTo: "draft-1", show: draft.value }));
yield* humanReview("approve", { rewindTo: "draft-1", show: draft.value }); // the same, shorter
```

The run waits, without holding a worker, until someone approves it, rejects it or sends it back with a note, on the workbench's Review page. `show` is what they are to judge: a film, a picture, a text, or an object with several of those and a question. Sending it back to a step forgets that step and everything that started after it finished. `rewindTo` is the step it goes back to when the reviewer names none, and the step before the review when it is left out. The run fails when it has no step of that name. `agent` adds what the reviewer said to its prompt by itself, and a handler of your own finds it in `StepContext`'s `feedback`.

A reviewer can attach pictures (PNG, JPEG, WebP) and films (MP4, WebM) to any answer, up to 20, by picking them or dropping them on the verdict. They show what is meant, so a picture alone is enough to send a run back. The review answers with them, and so does the step the run goes back to:

```ts
const { note, attachments = [] } = yield* humanReview("approve", { show: draft.value });
// each: { artifactId, name, mimeType, url, bytes, sha256 }, with `url` the address the control plane serves it at
```

Each is a file of the run, uploaded to it before the answer. An answer sent to the API names them the same way, and only `artifactId` is believed: the control plane looks up the rest, and refuses a file of another run.

Whether a run waits at all is the factory's `approval`:

| `approval` | A review | A last verdict below the pass mark |
| --- | --- | --- |
| `"person"`, the default | waits for a person | fails the run, unless a person approved the work since |
| `"auto"` | passes by itself when the last verdict did, or when nothing judged the work. Otherwise it waits | the same |
| `{ from: 90 }` | passes by itself from that score on, when nothing blocks. Otherwise it waits | the same |
| `"afterwards"` | never waits | fails nothing |

With `"afterwards"` you approve or reject what came out under **Finished** on the Review page. Whatever the workflow does after its review, such as publishing, happens before anybody has looked.

You can choose another one on the workbench's Approvals page, without touching the code. It counts from the next review on, and stays when the factory changes.

### A review page of your own

Every factory has a review page. To make your own, write an Effect UI component in a file named after the factory, `verticals/<name>/review/<factory id>.ts`:

```ts
import { Decision, Media, reviewPage, ReviewEvents, ReviewProps, Score } from "@factorify/sdk/review";
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

const Message = UiSchema.TaggedEnum({ Scored: { likeness: Schema.NullOr(Schema.Number) }, Decided: { event: ReviewEvents } });

export const FilmReview = Html.component({
  name: "FilmReview",
  props: ReviewProps,
  events: ReviewEvents,
  message: Message,
  model: Schema.Struct({ likeness: Schema.NullOr(Schema.Number) }),
}).make({
  init: () => ({ likeness: null }),
  update: {
    Scored: ($, { likeness }) => $.evolve({ likeness }),
    Decided: ($, { event }) => $.emit(event),
  },
  view: (h, model) =>
    h.div(
      Media(h, { files: h.props.main }),
      Score(h, { label: "Likeness", of: 5, score: model.likeness, onPick: (likeness) => Message.Scored({ likeness }) }),
      Decision(h, { props: { ...h.props, data: model }, onEmit: (event) => Message.Decided({ event }) }),
    ),
});

export default reviewPage(FilmReview);
```

- **`h.props`** has the `run` with its `title`, `status` and `input`, its `steps` with what each made and scored, its `files`, what to look at first (`main`), what the review shows (`show`), and what people said before (`annotations`).
- **`Decision`** is the note, the tags and the buttons with their keys. `data` holds the fields of your page. They are kept with the verdict, `humanReview` answers with them, and a step that the run is sent back to is given them. When the page itself has the reviewer pick the step, such as the one clip to make again, offer only that one: `review: h.props.review && { ...h.props.review, steps: ["clip-3"], sendsBackTo: "clip-3" }`. `h.props.review` is null when no review waits.
- **The other pieces** are `Ticks` for faults, `mediaTime` and `playMedia` to mark a moment in a film and go back to it, `Section`, `Press`, `Value`, `Scores`, `Steps` and `Earlier`. Tailwind's classes work too.
- **For one review,** name another page: `humanReview("cut", { page: "film-cut" })` uses `review/film-cut.ts`.
- **Pictures and films** that the reviewer attaches are `Decision`'s work. Hand its events on as you do an answer, and it is given them back as `attachments` in `h.props`. `Attached` draws them elsewhere.

Build the workbench after you change a page: `pnpm --filter @factorify/workbench build`, with `FACTORIFY_VERTICALS_DIR` set when your factories live elsewhere. While you write one, `pnpm --filter @factorify/workbench dev` shows each change at once. When a page breaks, the standard one takes its place and says why.

A page runs in the browser. What it shares with the workflow, such as the schema of a step's value, goes in a file that imports nothing from Node. To test one, give it `reviewProps` from `@factorify/sdk/testing`, as [the example does](../verticals/example/review/example-editorial.test.ts).

A few settings need no page. A person can change them in the workbench too:

```ts
defineFactory({ workflow: film, review: { quickTags: ["great hook", "too slow"], autoPlay: false } });
```

### A surface for one review

A review can bring HTML and CSS of its own, without a page in the workbench and without building it again. It is drawn where the run's media would be, beside the same verdict, note, attachments and keys:

```ts
yield* humanReview("storyboard", {
  rewindTo: "storyboard",
  show: { scenes },
  surface: {
    html: `<ol id="scenes"></ol>
      <script>
        review.onContext(({ show, review: waits }) => {
          scenes.replaceChildren(...show.scenes.map((scene, index) => {
            const item = document.createElement("li");
            item.textContent = scene.title;
            item.onclick = () => {
              review.setData({ tooDark: [index] });
              review.setNote("Scene " + (index + 1) + " is too dark");
              if (waits?.steps.includes("storyboard")) review.pickStep("storyboard");
            };
            return item;
          }));
        });
      </script>`,
    css: `li { animation: rise 0.4s both } @keyframes rise { from { opacity: 0; translate: 0 8px } }`,
  },
});
```

`surface` is `{ html, css }` written out, up to 262,144 characters together, or `{ file: "board.html" }`: an `.html` file the run published, by its name or its address. With `ForReview` it is the same field. A review that names a `page` as well is drawn on that page, which is given `surface` in its props and places it with `Surface`.

The surface runs in a frame that is no part of the workbench (`sandbox="allow-scripts"`, never `allow-same-origin`). It has no sign-in, no storage and no way to the page around it. Its own scripts, styles, `@keyframes`, SVG, canvas and WebGL run as written. It can load pictures, films and sounds from the run's own files and nothing else: no script, style or font from another address, no request from a script, no form, no pop-up. So everything it needs is in the HTML, or among the run's files.

That keeps the workbench and its sign-in out of a surface's reach. It is no promise that a surface written to do harm can send nothing of what it is shown away: no policy of a browser forbids WebRTC, for one. A surface is part of its workflow and is trusted as that code is, so do not publish one that an agent or a stranger wrote and nobody read.

It talks to the review through `window.review`:

| | |
| --- | --- |
| `review.onContext(listener)` | Calls `listener` with what there is to judge, now and whenever it changes: `{ type, run, review, show, files, attachments, theme }`. `type` is `init` the first time and `update` after that. Returns a function that stops it |
| `review.context` | What it was last told, or null before the first time |
| `review.setData(fields)` | Fields that go with the verdict as `data`, added to those it set before |
| `review.setNote(text)` | Writes the note. The reviewer can still change it |
| `review.pickStep(name)` | Picks the step under "Goes back to". One the review does not offer is ignored |
| `review.resize(height?)` | The frame is as high as the document by itself. This measures again, or says the height in pixels |

The same messages can be posted by hand: the workbench sends `{ type: "init" | "update", ... }` to the frame, and hears `{ type: "resize", height }`, `{ type: "setData", data }`, `{ type: "pickStep", step }` and `{ type: "setNote", note }` from it. Anything else is left unheard. A surface cannot give the verdict: the reviewer does, with the buttons or with G, R, B and N, which also work while the surface has the focus. `files` and `attachments` come with whole addresses, for `<img>` and `<video>`. `theme` has the workbench's colours, which are also CSS variables of the surface's root, such as `var(--foreground)`.

### Two results side by side

Small differences are easier to see side by side. `review: { mode: "blind-comparison" }` in the factory has its results shown in pairs, as A and B, without saying which is which. Anyone can switch under **Page settings** on the review page: it counts from the next run on, and what is open stays as it is.

- **A pair** is two results of the same title that wait at the same point, or that have both finished and nobody has judged. One without a partner is reviewed by itself. **Compare with...** puts any two runs of the factory side by side. When one of them goes on or is sent back before you have answered, compare the two again.
- **The answer** is A, B or no difference, with a note and tags for each. It decides nothing by itself: the page then says which was which, and one more click keeps the better one and rejects the other.
- **To compare settings,** push the same items twice, each time with another `--armId`. The Annotations page counts how often each arm, and each version of the factory, was preferred over the other, and how often chance alone gives such a count. For the scores that the factory gave, whoever approves its work, run `pnpm factorify cp bandits.compare`: it sets what two arms made of the same items side by side, also while it waits for a person. Take at least six items for each two arms. With fewer, one arm that wins every time may still be chance.

A page of your own for it goes in the same file as the review page:

```ts
export const compare = comparePage(FilmComparison); // takes CompareProps, emits CompareEvents
```

`Sides` draws something for each of the two, and `Preference` is the answer with its keys. [The example](../verticals/example/review/example-editorial.ts) has one with a score for each. The page is given no run, setting or score. What a review `show`s is on it, so leave the name of a model out of that.

### Everything people said

Each answer is an *annotation*: the verdict, the note, the tags, the fields of the page it was given on, and the pictures and films attached to it. All of them are on the workbench's Annotations page. To read them elsewhere, use `pnpm factorify cp annotations.list --factoryId films`.

## Rewarding what happened afterwards

A run that passed earns its arm its score. One that a person rejects, at its review or afterwards, earns nothing. Give the factory a `reward` to count how the work did in the world too:

```ts
reward: {
  scoreWeight: 1,
  metrics: [
    { metric: "signups", weight: 2, fullMarkAt: 50 }, // 25 earns half
    { metric: "read_to_end", weight: 1, afterHours: { from: 20, to: 30 } }, // in percent, measured about a day later
  ],
},
```

Record a metric when you have it, and the arm's reward is corrected. Name the run by its `runId`, or by an [external ref](#external-refs) when the number comes from another system. `afterHours` compares works at the same age: for a ref that is the time since it was published, and for a run the time since it ended, unless you pass `lagHours`, as when posting happens later. The metric `score` gives a run a score after it ended:

```sh
pnpm factorify cp runs.recordMetric --runId run_abc123 --json '{"metricKey":"signups","value":12,"unit":"count","source":"manual","lagHours":24}'
pnpm factorify cp runs.recordMetric --json '{"ref":{"system":"cms","kind":"article","externalId":"art-42"},"metricKey":"signups","value":12,"unit":"count","source":"api"}'
```

## What a good one costs

Say in the factory what one good run makes, as in `unit: { name: "article" }`, and Factorify says what one costs:

```sh
pnpm factorify cp economics.get --factoryId article --from 2026-12-01
```

The answer splits what was spent into making, rework, scrap, stopped runs and what is still open, for the factory and for each arm. A run counts on the day it started. What a subscription covers is at its list price, beside what was paid. What nobody knows the price of is said as such.

## A supervisor

An agent can look after a factory for you. When something is wrong with what was made since it last looked, it stops the factory, mends the code, proves it on a run that had gone wrong, and starts the factory again:

```ts
defineFactory({
  workflow: film,
  // ...
  supervisor: {
    agent: Agent("supervisor", { instanceId: "claude", model: "opus" }),
    every: "30 minutes",
    prompt: `Look at the films made since your last look. Captions are right, one outfit throughout, no answer given
      away early. After a fix, stay until the first new film is good.`,
  },
});
```

**Who looks.** Any agent can: name it with [`instanceId`](#whose-account-answers), or add `type: "t3"` for one that [T3 Code runs](#agents-you-run-in-t3-code).

**When it looks.** `every` is in minutes, hours or days. When nothing is new it is not started, unless runs have waited or been under way for four times as long. It is one conversation from start to start, so it knows what it found before.

**What it may do:**

| Setting | Without it | What it says |
| --- | --- | --- |
| `may` | `"fix"` | `"stop"`: it stops the factory and leaves the rest to you. `"tell"`: it only tells you what it finds |
| `tries` | 3 | How many changes it may put to use for one problem. After that it leaves the factory stopped and asks for you |
| `test` | none | A command that must pass before changed code is used, such as `"pnpm test"` |

`tools` on its agent gives it [functions of your own](#tools-of-your-own) as well.

**How a fix gets in.** The agent works in the checkout that holds the vertical. Changed code is checked first, and then used for every run that the worker takes up from there on, without a restart. Code that cannot be used leaves everything as it was. When its worker goes down in the middle of a change and the vertical does not load after that, the worker puts back the files that the agent had written, and tells you where the half-made change is kept. The agent commits what it changed with the git identity of the machine, and pushes nothing unless your project's instructions say so.

**What it cannot do.** It cannot change rubrics, pass marks, arms or settings of the factory, and tells you instead. After a change it starts the factory again only when a run that it had made again came out well. What you stop, only you start.

**What you can do**, on the factory's page in the workbench or with `pnpm factorify cp supervisors.<name>`:

- **Look now** (`lookNow`), with a message if you like: "The captions of Tides are too small." It then has all its tries again.
- **End it** (`stop`), whatever it is doing. It comes back after its usual time and is told that you ended it.
- **Turn it off** (`turn`), and it only comes when you ask it to look.

What it did is on the Notifications page. The bell rings, and an email goes out, only for what waits for you.

- It needs a machine whose worker has the factory's code. That worker starts a second one beside itself for it, whose id ends in `-supervisor`.
- **Its commands run as the user that runs the worker**, as those of your workflows do. They are not given the worker's token or keys. For an agent that changes nothing, set `may` to `"stop"` or `"tell"`: it then has no shell.
- A fix reaches the worker that made it. When others have the same code, the agent names them to you: update and restart those. Until you do, they are not given the run that is to prove the fix.

## The parts of a step

A step often does several things that nobody sees from outside: it renders, checks, asks a program. Tell of each with `recordPart`, and the figures show where the time of a step goes and which part fails:

```ts
yield* step("preview", Effect.gen(function* () {
  const began = yield* Clock.currentTimeMillis;
  const sheet = yield* command("sheets", [board]);
  yield* recordPart({ kind: "contact-sheet", ok: true, durationMs: (yield* Clock.currentTimeMillis) - began, program: "sheets" });
  return sheet;
}));
```

- A part has a `kind`, whether it was `ok` and its `durationMs`. It may say its `name` within the step, how long it waited before it began (`waitedMs`), that kept work answered and nothing was done (`cached`), which try it was (`attempt`), the `program` or the `model` that did it, and of a failure its `errorSignature`.
- The parts are told together with the step's outcome, also when the step fails. Each is kept as a span under the span of its step, so `GET /v1/runs/:runId/spans` shows them, and `analytics.diagnostics` counts them by kind. A new kind needs nothing but its name.
- Telling of a part never fails a step and changes nothing of the run: one that cannot be read is left out, and a step tells of 200 at most.

## External refs

When a step makes something in another system, such as a post, say so with `publishRef`. The ref is saved together with the step's outcome, and a number that arrives for the post later finds its run. The `key` is one that lets the system [tell a repeat](#not-doing-things-twice):

```ts
yield* step("publish", Effect.gen(function* () {
  const { id, url, publishedAt } = yield* postElsewhere(draft.value, key);
  yield* publishRef({ system: "cms", kind: "article", externalId: id, url, publishedAt });
  return id;
}));
```

- A run may have many refs, and each belongs to one run. When another run has one already, the step fails for good and names that run.
- When you send a run back past that step, a metric of its refs is refused until the new work publishes them again.
- A reward goes by the latest number of each metric, whichever ref it was of. When a run makes more than one thing, give each number a name of its own, such as `cms_views` and `feed_views`.
- For what a person posts by hand, `pnpm factorify cp refs.record` does the same. `refs.list` and `refs.find` look refs up.
- A time without a zone is read as UTC.
- Refs stay when the history of a run is deleted, so late metrics still find it.

## Waiting

```ts
const Reply = DurableDeferred.make("reply", { success: Schema.Struct({ ok: Schema.Boolean }) });

yield* DurableClock.sleep({ name: "cooldown", duration: "3 hours" }); // or sleep("cooldown", "3 hours")
const reply = yield* DurableDeferred.await(Reply); // or waitForSignal("reply", Schema.Struct({ ok: Schema.Boolean }))
```

A waiting run holds no worker, and a restart does not lose the time that has passed. To give up after a while, race the two with `Effect.raceFirst`. You can race a step in the same way: when the timer or the signal comes first, the step is stopped, and what it had cost counts. A signal can have any name but `human_approval`, which a review is decided with. One that comes early is kept, and when a run ends, a `signals_unused` event names those it never used. Send a signal with:

```sh
pnpm factorify cp signals.send --runId <runId> --signalName reply --payloadJson '{"ok":true}'
```

A value that does not fit the schema is refused, and the run waits on. A check of your own, such as `Schema.makeFilter`, runs only in the workflow, so a value can still fail the run with `value_unreadable`. Resume it, and it waits for the signal again.

A name is answered once, so number the names to hear several: `reply-1`, `reply-2`. When a run is sent back past a signal or a timer, the signal must be sent again and the timer starts over.

Wait for anything outside with a signal, or in a step. A workflow that waits between its steps for something else holds its worker, so it fails with `workflow_stuck`: after a minute when nothing but its own code could end the wait, as with a `Deferred`, and after an hour of a promise, a call or an `Effect.sleep`. Nobody is asked for a review meanwhile either, so race one with `DurableClock.sleep`, never with `Effect.sleep`.

## Running on a schedule

The workbench's Schedules page queues runs of a factory by a cron expression, in a time zone of your choice. Each run gets the schedule's payload as its input, so it must be a JSON object. Its overlap policy says what happens when the last run is still open:

| Policy | When the last run is still open |
| --- | --- |
| `skip` | The slot is counted as skipped |
| `buffer_one` | One slot waits until that run has ended. A further one is counted as skipped |
| `cancel_other` | That run is cancelled, and the new one starts when it has stopped |
| `allow` | The new run starts beside it |

**A run that waits for a review is open.** Under `skip`, a factory with a review skips every slot until somebody has decided, so choose `allow` when its runs do not get in each other's way.

After the control plane was off, a schedule fires its latest slot, once, if that is no older than `catch_up_window_sec` (an hour by default).

## Started by another system

A webhook starts a run of a factory for each call that it gets. Make one on the workbench's Schedules page, or with `pnpm factorify cp webhooks.create --factoryId note --name cms`, which answers with its address (`ingestPath`) and, this once, its secret. The body is the run's input. Whoever calls it signs the body with HMAC-SHA256:

```sh
BODY='{"topic":"tides"}'
ID=$(openssl rand -hex 8)
SIGNATURE=$(printf '%s.%s' "$ID" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.* //')
curl http://127.0.0.1:4310/v1/webhooks/<id>/ingest -H 'content-type: application/json' \
  -H "x-delivery-id: $ID" -H "x-factorify-signature: sha256=$SIGNATURE" --data-raw "$BODY"
```

A call that comes twice starts one run. A sender that signs the body alone, as GitHub does, may leave the id out, and then the same body counts once. The names of the two headers, a filter and which field becomes which are settings of the webhook.

## Child runs

```ts
const clip = yield* Clip.execute({ scene: 1 }).pipe(Effect.provideService(RunAs, { factoryId: "clips", title: "Opening" }));
const other = yield* runChild("clip-2", clips, { title: "Ending", input: { scene: 2 }, arm: "warm" }); // shorter, by its factory
```

Either queues a run of the factory `clips` and waits for what its workflow returns. Any worker may take it, so children spread over your machines. The bandit chooses its arm, unless you name one, as `armId` in `RunAs`. Without a `factoryId` it is the factory whose id is the workflow's name, or else the only one that carries out that workflow. `Clip.annotate(RunAs, { ... })` says these of every child.

If the child fails, `execute` fails with the child's own error, typed, and `runChild` with a `StepFailed`. An `execute` with the same `idempotencyKey` is the same child, so have the key say what differs. For `runChild`, where only the workflow is at hand, name its factory: `runChild("clip", clip, { factoryId: "clips", title, input })`.

When this run ends before its child, the child is cancelled. With `parentClosePolicy: "abandon"` it goes on, and with `"terminate"` it is stopped at once. `parent_close_policy` under `[runs]` in `config.toml` says what a child does whose call names none.

A run that you resume goes on with the same child: the child tries again what failed, and its finished steps keep their values. One that a judge turned down has nothing to try again: resume that child from one of its steps first. A new child starts when you send the run back to a step before the child, when the child's input has changed, or when the child cannot go on, because its history was deleted or no worker has its version any more.

## Workspaces

One control plane can carry the work of several tenants, teams or projects. Say which one a run is for when you start it, as `workspaceId`: a name of your own, of 1 to 128 letters, digits and `. _ - : @`. Factorify gives it no meaning.

```sh
pnpm factorify queues push --factory note --workspace acme --file items.json
pnpm factorify cp queues.push --queueId default \
  --json '{"factoryId":"note","workspaceId":"acme","items":[{"title":"Tides","payloadJson":"{\"topic\":\"tides\"}"}]}'
```

- A run keeps its workspace for good. One that is started without a `workspaceId` belongs to none.
- A schedule or a webhook with a `workspaceId` puts each run that it starts in it.
- A child run belongs to the workspace of its parent. To put it in another, name it: `runChild("clip", clips, { title, input, workspaceId: "acme" })`, or `workspaceId` in `RunAs`.
- A workflow reads its own as `run.workspaceId`, or `(yield* RunContext).workspaceId`. It is undefined for a run that belongs to none.
- An item is a duplicate only of a run of the same workspace, so each workspace may run the same input once. Two results are set side by side only when both are of one workspace.

Every list and figure takes `workspaceId`, and then has nothing of another workspace, and nothing of a run that belongs to none: `runs.list` with any `bucket`, `approvals.list`, `runs.reviews`, `analytics.get`, `analytics.outcomes`, `analytics.throughput`, `analytics.diagnostics` and `economics.get`. `pnpm factorify runs list --workspace acme` and `pnpm factorify review --workspace acme` do the same. `workspaces.list` says which workspaces there are, with how many runs each has and how many of them wait for a person. The name is matched as it is written: blanks about it and capitals count, so ` acme` and `ACME` find nothing of `acme`. Only a `workspaceId` of nothing at all asks for every run, so a program that takes the name from somebody else makes sure that it is not empty.

Once a run belongs to a workspace, the workbench's Workflows and Review pages have a list of the workspaces beside that of the factories. What you choose there stays in the address, and each run says which workspace it is of.

A workspace keeps work apart, not people: whoever may call the control plane can ask for any of them. A program that serves several customers asks for each customer's own, and gives nobody the control plane itself.

### A budget for a workspace

A workspace has no limit until you give it a budget. Each of its three limits is its own, and may be left out:

```sh
pnpm factorify workspaces set-budget acme --monthly-usd 50 --per-run-usd 2 --max-concurrent-runs 3
pnpm factorify workspaces set-budget acme --monthly-usd 80 --per-run-usd none   # the others stay, and none takes one off
pnpm factorify workspaces usage acme          # spent this month, what is left, runs under way, by factory
pnpm factorify workspaces budget acme
pnpm factorify workspaces budgets             # every budget there is, also of a workspace without a run yet
pnpm factorify workspaces remove-budget acme  # no limit again
```

Over HTTP these are `PUT`, `PATCH`, `GET` and `DELETE /v1/workspaces/acme/budget` with `{"monthlyUsdCap": 50, "perRunUsdCap": 2, "maxConcurrentRuns": 3}`, `GET /v1/workspaces/acme/usage`, and `GET /v1/workspace-budgets` for all of them. A `PUT` takes the place of the budget before, so send every limit that is to hold. A `PATCH`, which is what `set-budget` sends, keeps the limits that it does not name, and `null` takes one off. Either is refused when no limit would be left: to take the budget off, use `DELETE`. A cap of 0 lets nothing start, in any month, until it is raised. The month is the calendar month of UTC, and what a run cost counts in the month in which it was paid.

- **Starting.** Once the month's cap is spent, whatever would start a run for the workspace is refused with 402 and the code `budget_exceeded`, whose `details` hold `capUsd`, `spentUsd`, `remainingUsd`, `periodStart` and `periodEnd`. That is a push, a file, a topic proposal, a webhook and a child run alike. A schedule skips the slot and says why. Whoever sends a webhook is told the code and no figures, which are the operator's.
- **Waiting in line.** Queued runs of the workspace wait while its month is spent, or would be by what its running runs may still spend, and while `maxConcurrentRuns` of its runs are running. That holds for a run that goes on after a review as well. `pnpm factorify diagnose <run>` says which, with the command that raises the limit.
- **Under way.** A paid call that would take a run past `perRunUsdCap`, or the workspace past its month, is refused before it is made, and a run whose budget is used up starts no further step. It fails with the signature `workspace_budget_exceeded`. Raise the budget and `pnpm factorify runs resume <runId>` carries it on from where it stopped. A step that has begun is finished, with what it keeps of a job that is paid for.
- **A run and the runs it started.** `perRunUsdCap` counts a run together with the runs it started in the same workspace, and with what its steps cost when they were done again after a review. While several of them are carried out at once, each is told an equal share of what is left, so that together they stay within it.
- **Both caps together.** The month alone is told to each run whole: runs under way at once can each spend what is left of it in the step they are at. Set `perRunUsdCap` as well where that matters, since then no more runs are claimed than the month has room for.

A step is billed after it ran, so a workspace can end a little above its cap: by at most what the steps under way at that moment cost. Runs of other workspaces, and runs that belong to none, are never limited by any of this.

The workbench has all of this on its **Workspaces** page. Each workspace is a row: what it has spent this month against its cap, how many of its runs are running against how many may, what one run may cost, and links to the runs that wait for a review, to all its runs and to its webhooks. A bar is amber from 80% of a cap and red once the cap is reached, and the row then says in words what is refused, so that the colour is never the only sign. A budget is set, changed and removed there: a change sends only the limits that you changed, as `PATCH` does, and removing asks first. **Set a budget** at the top takes a workspace of any name, also one that has no run yet.

## Telling another system

An outbound webhook is an address that the control plane calls when a run waits for a person, passes, or ends in any other way. It is the other direction of [a webhook that starts runs](#started-by-another-system).

```sh
pnpm factorify outbound-webhooks create --name product --url https://product.example.com/hooks/factorify \
  --events run.waiting_for_review,run.completed,run.failed --workspace acme --workbench-url https://factory.example.com
```

The answer holds `signingSecretOnce`. Keep it: it is shown this once, and afterwards only a hint of it. Without `--workspace`, or with `*`, the webhook is told of every run. `list`, `show`, `update`, `delete`, `rotate-secret`, `deliveries` and `ping` are the other commands: `update` changes only what it names, and `--workbench-url none` takes that address off. And `/v1/outbound-webhooks` has the same over HTTP.

In the workbench they are under **Settings**, as **Outbound webhooks**: the list says where each sends, whose runs and which events it is told of, whether it is on, paused or was turned off because nothing got through, and how its last try went. **Deliveries** shows what a webhook was sent, with the event, the answer of the receiver, how often it was tried and when. A webhook is made, changed, sent a ping, given a new secret and deleted there, and the list can be narrowed to one workspace, which a link on the Workspaces page does. The signing secret of a new webhook, or a new secret, is shown once, in a window that only its own button closes. The page keeps it nowhere else: not in the address, not in what the browser stores, and not in its history, so going back or loading the page again does not show it.

Each delivery is a `POST` of JSON:

```json
{ "id": "owd_5f0c...", "type": "run.completed", "createdAt": "2026-06-01T12:00:00.000Z",
  "data": { "runId": "run_1", "factoryId": "note", "workspaceId": "acme", "title": "Tides", "status": "passed", "costUsd": 0.42, "durationMs": 91000 } }
```

| Event | `data`, beside `runId`, `factoryId`, `workspaceId` and `title` |
| --- | --- |
| `run.waiting_for_review` | `approvalId`, `reviewName`, and `reviewUrl`: the page on which to decide it, which begins with `--workbench-url` |
| `run.completed` | `status` (`passed`), `costUsd`, `durationMs` |
| `run.failed` | `status` (`failed`, `rejected`, `cancelled`, `terminated` or `timed_out`), `error`, `errorSignature`, `costUsd`, `durationMs` |

Check that a delivery is yours before believing it. The header `X-Factorify-Signature` is `t=<seconds since 1970>,v1=<hex>`, and the hex is the HMAC-SHA256, with the webhook's secret, of the seconds, a dot and the body exactly as it came:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

const isOurs = (secret: string, body: string, header: string): boolean => {
  const { t = "", v1 = "" } = Object.fromEntries(header.split(",").map((part) => part.split("=")));
  if (!/^[0-9a-f]{64}$/.test(v1)) return false; // so that both sides below have 32 bytes
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const fresh = Math.abs(Date.now() / 1000 - Number(t)) <= 300; // refuse one that is sent again later
  return fresh && timingSafeEqual(Buffer.from(v1, "hex"), expected);
};
```

`X-Factorify-Event` names the event and `X-Factorify-Delivery` the delivery, which is the `id` of the body. A delivery that is tried again keeps its id, so answer one that you have seen with a 2xx and do nothing more.

- **Answer quickly, with a 2xx.** A try is given up after ten seconds. No answer, a 5xx, 408, 425 or 429 is tried again after 30 seconds, 2, 10 and 30 minutes, 2, 6 and 12 hours. Any other answer ends the delivery at once, and a redirect is not followed.
- **In order.** The deliveries of one webhook go out one at a time, in the order of what happened, so one that waits to be tried again holds those after it. No other webhook waits for it, and no run ever does.
- **A receiver that is gone.** After eight tries of one delivery, or twenty tries in a row that failed of whatever deliveries, the webhook is turned off, and you are told as of anything that waits for you. So is one whose secret cannot be read any more, because the control plane has another secrets key: give it a new one with `rotate-secret`. What waited is kept, and nothing new is while it is off. `outbound-webhooks update <id> --enabled true` turns it on again: it gets what still waited, and counts afresh.
- **Changed.** A webhook that is given another workspace or other events is no longer sent what waited and does not fit it now. Another name or address changes nothing of what it is owed.
- **How it went.** `outbound-webhooks show <id>` has `lastStatus`, `lastError` and `failureCount`, and `outbound-webhooks deliveries <id>` each delivery with its tries. They are kept for 30 days. `outbound-webhooks ping <id>` sends a `webhook.ping` to try the address.
- **Where it may lead.** Only to the public internet, over http or https: an address of this machine or a private network is refused, also behind a name, when the webhook is set up and again at every try. For a receiver beside the control plane, start it with [`FACTORIFY_WEBHOOK_PRIVATE_ADDRESSES=1`](SETTINGS.md). Where a cloud tells a machine about itself is never called, whatever is allowed.
- **How much.** `title` is cut after 300 characters and `error` after 2,000. Ask the control plane for the run to read all of it.

A webhook is told of what happens from the moment it is made or turned on, and of nothing older than a day after the control plane was off.

## Files

Commands and agents start in the run's folder. **Do not count on a file from an earlier step:** another worker starts with an empty folder. Make and publish a file in one step, and pass on its address:

```ts
const film = yield* step(
  "film",
  { needs: ["render"], success: ArtifactSchema },
  command(["./film.sh", "film.mp4"]).pipe(Effect.andThen(publishFile("film.mp4"))),
);
```

### Folders of the machine

A step can put a whole folder of its machine into the bucket, wherever on the machine it is, such as the output of a tool that nobody needs at hand any more:

```ts
const kept = yield* step("archive", { success: StoredFolderSchema }, storeFolder({ folder: "/renders/2026-10", as: "renders/2026-10", thenRemove: true }));
```

- Each file is kept at `folders/<as>/<its path>`, and `folders/<as>.manifest.json` lists them with the size and the SHA-256 of each. A link is listed with what it points to, and is not followed. Empty folders are not kept.
- Each file is **read back from the bucket and compared** with the one on the disk. With `thenRemove` the folder goes from the machine once all of them came back the same and nothing in it changed meanwhile. Otherwise it stays, and the step fails with what was wrong.
- What the bucket has already is not sent again, so a step that is tried again goes on where it stopped.
- A folder with a file of more than 4.9 GiB, or with something that is neither a file, a folder nor a link, is refused before anything is sent.
- It needs a worker that has R2. Folders that are to go once they are old need no step: [name them in `config.toml`](SETTINGS.md#other-folders-of-a-worker), and every worker tidies them by itself.

## Images, video and sound

```ts
import { elevenMultilingualV2 } from "@factorify/media-elevenlabs";

const speech = yield* generate("speech", { kind: "audio", model: elevenMultilingualV2, prompt: text, options: { voiceId: "your-voice" } });
```

It answers with the published file, `requestId` and `costMillicents`. Pass earlier work or files for the model to use as `continueFrom` and `references`. What a model does not take is refused before anything is spent, and so is a call that would take the run over its limit. A repeated step collects the job it already paid for.

ElevenLabs is the only provider. A worker offers it when it has `ELEVENLABS_API_KEY`.

## When a step fails

- **For now:** fail with `new StepError({ signature, message, retryable: true })`, or let a command exit with 75. The step is tried again later: 5 tries in all, unless `max_attempts` under `[retry]` in `config.toml` says otherwise. These fail for now as well:
  - A command that something else ended, such as the system when memory runs out, unless it buys something.
  - An agent whose service is away or has no room, whose program crashed, or that ran out of time. When a key pays for the agent, only the service counts, and not once it has begun to answer: the key would pay twice.
  - An agent whose answer does not fit its schema. It is asked, and paid, again each time.
  - An agent's answer, or a file, that cannot be stored because the control plane or R2 is away for over a minute.
- **No room:** when an agent or a media provider says that you have reached its limit, such as the usage limit of a subscription, the run waits and asks again, before long every 10 minutes. That uses up no tries for 24 hours, but a try that cost something always counts. A step of your own does the same when its `signature` starts with `provider_rate_limit_`, followed by a name.
- **A spend limit of the day:** when the cap of the day or of its queue refuses a paid call, the run waits until midnight UTC. That uses up no try, unless the step had already paid for something.
- **For good:** anything else, or the last retry. The run fails unless you catch it by its tag: your own, `StepError`, or the `StepFailed` of a [short form](#short-forms).

To decide yourself how often and when, use Effect's `Activity.retry`. The platform then adds no try of its own:

```ts
yield* buy.pipe(Activity.retry({ times: 2, while: (error) => error._tag === "SoldOut" }));
yield* agent("draft", { prompt }).pipe(Activity.retry({ times: 3, while: ({ retryable }) => retryable === true }));
```

Each try is a step of its own on the run's page (`buy`, `buy#2`, `buy#3`). All have the same `idempotencyKey`, and to a reviewer who sends the run back they are one step. A provider without room uses up none of them, and neither does a control plane that is away.

A step whose worker is killed is tried again as well, and counts as a try. After the last one it is a `StepFailed` with the signature `worker_lost`. A worker that you stop or update hands its runs back without using up a try, each once its step at hand is done or some seconds have passed.

`signature` names the kind of failure, such as `voice_quota`. Leave ids and times out of it: when one keeps coming back you get an alert, and the queue runs one at a time until a run passes or waits for a person. You can run a failed run again for 90 days (`closed_run_history_days` in `config.toml`), and its finished steps keep their values.

## Changing a workflow

A run stays on the version it was created with. Rewording a prompt or fixing a handler is safe. **Renaming, adding, removing or reordering steps, changing what one returns, or asking more of an arm, needs a new version:** annotate the workflow with it, before you call `toLayer`, and list the old one until its runs have ended:

```ts
const NoteV2 = Workflow.make("note", { ... }).annotate(Version, 2);

defineFactory({ workflow: NoteV2, layer: NoteV2Live, previousWorkflows: [{ workflow: Note, layer: NoteLive }] });
```

Going from a short form to the one written out changes nothing for an activity, a review or a signal. A timer and a child run get another name in the run's journal, so those need a new version.

A run reads its arm by the version it was created with. When the arm does not fit, the run fails before it does anything (`arm_malformed`), and says which setting is wrong and what it may be.

When a run under way meets changed code without a new version, it goes on as well as it can. A renamed step is done, and paid for, again, and the run's page and `pnpm factorify diagnose <run>` say so.

A run also keeps the pass mark and the criteria it was created with. To judge an item by a changed rubric, queue it again under another title, since the same title and input would be skipped. Benchmarks and GEPA always go by the rubric as it stands. A change of who approves the work counts at once, for the runs under way too.

To know before you deploy, give `replayRun` of `@factorify/sdk/testing` the `workflow` of the changed factory, a run's `input`, its `entries` (`pnpm factorify cp runs.entries --runId <run>`) and, when the workflow has `settings`, those as `arm`. It carries nothing out, and answers whether they still fit.

`factorify diagnose` names a version that waiting runs still need and no worker has, and so does `factorify update` before it restarts anything.

## Testing without a server

A workflow that uses only what Effect has is tested with what Effect has, and knows nothing of Factorify: `it.effect` of `@effect/vitest`, `WorkflowEngine.layerMemory`, and `TestClock` for its timers and retries. A test that you already have stays as it is, and [one of ours](../packages/sdk/src/existing-workflow.test.ts) holds both engines to the same result.

```ts
it.layer(WelcomeEmailLive.pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))("a new customer", (it) => {
  it.effect("is welcomed", () =>
    Effect.gen(function* () {
      const running = yield* Effect.forkChild(WelcomeEmail.execute({ id: "7", to: "ann@example.com" }));
      while (running.pollUnsafe() === undefined) yield* TestClock.adjust("1 hour");
      expect(yield* Fiber.join(running)).toBe("welcomed");
    }),
  );
});
```

`testFactory` adds what Effect has no idea of: agents, judges, reviewers, signals and the arms of a factory.

```ts
import { expect, it } from "@effect/vitest";
import { neverUsed, testFactory } from "@factorify/sdk/testing";

// Not enough to pass without a person.
const verdict = { criteria: editorial.rubric.criteria.map(({ id }) => ({ id, score: 88, passed: true, evidence: "" })) };

it.effect("publishes what a person approved", () =>
  Effect.gen(function* () {
    const test = yield* testFactory(editorial, { arm: "dry", title: "Tides", input: {}, agent: { writer: "A draft", critic: verdict } });
    expect(test.state()).toEqual({ status: "waiting", waitingFor: ["approve"] });
    expect(yield* test.approve("approve")).toMatchObject({ status: "finished" });
  }),
);

// The last test of the file.
it("uses all that the factory says", () => expect(neverUsed(editorial)).toEqual([]));
```

The run gets from the factory what a real one would: the settings of the arm (the first one, unless you name another), the rubric, the pass mark and who approves. You answer for each agent, by its name or by the step that asks it, and for `command`, `file` and `media`. When the run waits, carry it on with `approve`, `sendBack`, `signal`, `finishChild` or `passTime`. `passTime` rings the run's timers, and moves the clock of `it.effect` with them. `test.entries()` has what each step gave, such as a verdict. See the [example's tests](../verticals/example/index.test.ts).

`neverUsed` goes by all the runs of the file, and names each criterion that no judge gave a result for and each setting that no code read.

The layers are built for each test, so give those that reach outside a stand-in: `testFactory(editorial, { layer: TestLive, ... })`. `testWorkflow(articleV1, { input, arm: { tone: "dry" }, passMark: 85 })` runs a workflow of the short form without its factory, such as an earlier version of it.

## Starting a worker

`pnpm factorify worker start` takes every workflow in `verticals/`. To choose them in code:

```ts
import { createWorker } from "@factorify/worker";

const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => stop.abort());
// Until it is stopped, and has finished or handed back what is under way.
await Effect.runPromiseExit(createWorker({ url: "http://127.0.0.1:4310", workflows: [notes.workflow], queues: { agent: 2 } }).run(), { signal: stop.signal });
process.exitCode = stop.signal.aborted ? 0 : 1;
```

`run()` works until it is interrupted. It ends by itself, and logs why, when the worker cannot start or is too old for its control plane. `factorify worker start` reads [the environment](SETTINGS.md#environment-variables), but a script does not: give it the `url` and the `token`, a `name` when another worker runs on the machine, `media: mediaFromEnv(process.env)` for sound, and as `supervised` the factories with a [supervisor](#a-supervisor), which `loadWorkflows` finds. [Settings](SETTINGS.md#worker-queues) explains `queues`.

### On a laptop

While a worker has a run, it keeps its machine from falling asleep by itself, on macOS and on Linux with systemd. A desktop with power settings of its own may not follow this: turn its automatic sleep off.

**Closing the lid still puts the machine to sleep.** If it sleeps for longer than the run's lease (90 seconds, `lease_reclaim_ttl_sec` in `config.toml`), the run goes back to the queue. The step that was under way is done and paid for again, and has used one of its tries.

### In a project of your own

The packages are not on npm yet, so link them from a checkout of Factorify where you ran `pnpm install`:

```json
{
  "type": "module",
  "dependencies": {
    "@factorify/sdk": "link:../factorify/packages/sdk",
    "@factorify/worker": "link:../factorify/packages/worker",
    "effect": "4.2.1"
  }
}
```

Keep each plugin in `<folder>/<name>/index.ts`, and start the control plane with `FACTORIFY_VERTICALS_DIR=<folder>`, so that it knows your factories. Run your worker's script with `tsx`. TypeScript checks the linked source of Factorify too, so it needs `"strict"`, `"exactOptionalPropertyTypes"`, `"skipLibCheck"`, `"noEmit"`, `"allowImportingTsExtensions"`, `"module": "ESNext"` and `"moduleResolution": "bundler"`.

### Run it as a service

`pnpm factorify install worker` keeps a worker running with launchd or systemd, and `pnpm factorify install control-plane` does the same for the control plane. Their settings are in `~/.config/factorify/worker.env` and `control-plane.env`. To write the service of a worker yourself:

```ini
[Service]
WorkingDirectory=/opt/factorify
EnvironmentFile=/etc/factorify/worker.env
ExecStart=/usr/bin/node --import tsx apps/cli/src/factorify-cli.ts worker start
Restart=always
RestartSec=10
KillMode=mixed
```

Without `KillMode=mixed` systemd stops the agents and commands together with the worker, and the steps they work on fail and use up a try.

With launchd, use the same command with `KeepAlive` and `RunAtLoad`. `PATH` must have the agents' programs. Restart it always: it ends with 1 when it cannot start, also when the control plane is not up yet. Set `FACTORIFY_WORKER_ID` when the machine's name may change.

## What differs from Effect's own engine

- **A run is queued,** by a person, a schedule, a webhook or a parent, and not started with `execute` from outside. Two queued runs are the same when they have the same title and payload, whatever the `idempotencyKey` says. That names a child within its parent, so each parent gets a child of its own.
- **In a workflow,** `execute` with `discard`, `poll`, `interrupt` and `resume` are not there. The run fails with `workflow_mistake` and says so.
- **A deferred** is completed by the run itself, by a signal, or on the Review page. An Effect program elsewhere cannot complete it.
- **An activity** that fails for now is [tried again by the platform](#when-a-step-fails), unless `Activity.retry` is there. In its `execute`, only a `DurableClock` and another workflow can be waited for: a deferred, a review or a second activity there fails the run with `workflow_mistake`. The child runs and clocks of an activity are its own, whatever another one calls its own.
- **`SuspendOnFailure`** changes nothing. A run that fails can always be [run again](#when-a-step-fails) from where it failed.
- **`DurableQueue`** is not there. `Needs` limits how many activities of a kind a worker does at once.
- **`withCompensation`** undoes things when the workflow fails, and not when somebody cancels the run or it runs out of time or of steps, so rent things with an expiry of their own. What was undone still counts as finished: run a failed run again from that step.
- **A layer** is built once for each worker, and not for each run.
- **Names** have up to 120 letters, digits, spaces and `. _ - / # : @ + = ,`.

## Going further

- [The example](../verticals/example/index.ts): research, draft, judge, review, publish. [The same in short forms](../verticals/example/short-forms.ts).
- [The exact rules](tx/design/typed-workflow-invariants.md) for replay, waiting, rewinding and versions.
