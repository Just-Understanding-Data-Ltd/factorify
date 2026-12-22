# Writing workflows

A *factory* does one kind of work over and over: write an article, cut a clip, check a report. Its *workflow* is the function that does the work once. Each item you queue becomes a *run*, and a *worker* on one of your machines carries it out by calling that function.

You write the function in TypeScript with [Effect](https://effect.website) and `@tx-agent-kit/sdk`. Anything you put in a named *step* is done once and remembered, so a run survives crashes, restarts, days of waiting and a move to another machine.

## The smallest workflow

Your own work lives in `verticals/<your-name>/`, which git ignores. Put this in `verticals/notes/index.ts`:

```ts
import { agent, defineFactory, definePlugin, workflow } from "@tx-agent-kit/sdk";
import { Effect, Schema } from "effect";

export const note = workflow("note", { version: 1, input: Schema.Struct({ topic: Schema.String }) }, (input) =>
  Effect.gen(function* () {
    const facts = yield* agent("facts", { prompt: `List five facts about ${input.topic}.` });
    const note = yield* agent("write", { prompt: `Write a short note from these facts only:\n${facts.value}` });
    return note.value;
  }),
);

export default definePlugin({
  id: "notes",
  name: "Notes",
  factories: [
    defineFactory({
      id: "notes",
      name: "Note",
      outputType: "text/markdown",
      workflow: note,
      rubric: {
        passMark: 80,
        criteria: [{ id: "true", label: "Every fact is true", weight: 1, hardBlocker: true }],
      },
      arms: [{ slug: "plain", config: { provider: "claude" } }],
    }),
  ],
});
```

Start the control plane and a worker, then queue one:

```sh
pnpm factorify:local          # in one terminal
pnpm factorify worker start   # in another

pnpm factorify cp queues.push --queueId default \
  --json '{"factoryId":"notes","items":[{"title":"Tides","payloadJson":"{\"topic\":\"tides\"}"}]}'
```

`payloadJson` is the workflow's `input`. A run whose payload does not fit the schema fails at once and says why. What the workflow returns is kept as the run's result.

The second argument tells you about the run: `(input, run) => ...`, where `run` has `runId`, `title`, `arm` (the settings of the variant this run tries), `rubric` (the criteria, as JSON text) and `passMark`.

## Steps

```ts
yield* step("name", handler);
yield* step("name", { needs: ["gpu:heavy"], success: MySchema }, handler);
```

The first time, the handler runs and its value is saved under the name. After that the step answers with the saved value and the handler does not run again.

- **Names** are unique within a run. In a loop, number them: `draft-1`, `draft-2`. Using a name twice fails the run and tells you which one.
- **Values** are text, which is what commands answer with. For anything else give a `success` schema: `Schema.Number`, `Schema.Json` or one of your own. A replay checks the saved value against it. A value may take up at most 262,144 characters as JSON, so put large output in a [file](#files).
- **`needs`** lists the capabilities the step takes room in. If this worker lacks one, or has no room and nothing else of the run to do, the whole run moves to a worker that can take it.
- Steps and waits go between steps, never inside a handler.

Three steps come ready made: [`agent`](#agents) asks an agent, [`generate`](#images-video-and-sound) makes an image, a video or sound, and [`judge`](#judging-and-doing-it-again) scores the work. Two handlers do too:

| Handler | What it does |
| --- | --- |
| `command(["ffmpeg", "-i", "in.mp4", "out.mp4"], { stdin?, timeoutSec? })` | Runs a program, without a shell, and answers with what it printed |
| `publishFile("out.mp4")` | Publishes a file and answers with its address and hash |

A handler can also be any Effect of your own. `StepContext` gives it the same tools and a few facts:

```ts
const subtitles = Effect.gen(function* () {
  const { tools, addCost, idempotencyKey } = yield* StepContext;
  const words = yield* tools.runCommand({ command: ["transcribe", "clip.mp4", "--request-id", idempotencyKey] });
  yield* addCost({ millicents: 400, providerId: "transcriber" });
  return words.split("\n").length;
});

const lines = yield* step("subtitles", { success: Schema.Number }, subtitles);
```

Costs count towards the run's spend even when the step then fails. A command reports its own by printing a JSON object with `costMillicents` and `providerId`.

## Agents

Give an agent a name and say what answers for it, then ask it in any step:

```ts
const Researcher = Agent("researcher", { instanceId: "claude-work", model: "opus", reasoning: "high" });
const Writer = Agent("writer", { instanceId: "codex-main", instructions: "Write plainly." });

const Facts = Schema.Struct({ facts: Schema.Array(Schema.String), sources: Schema.Int });

const found = yield* agent("research", { agent: Researcher, prompt: `Facts about ${topic}`, returns: Facts });
const draft = yield* agent("draft", { agent: Writer, prompt: `Write from: ${found.value.facts.join("; ")}` });
const fixed = yield* agent("fix", { thread: draft.thread, prompt: "Shorten it." });
return fixed.value;
```

`agent` is a whole step, so it has a name and is done once. It answers with:

- **`value`**: text, or typed data when you give a schema as `returns`. The agent is told the shape, and an answer that does not fit is tried again. `found.value.facts` is a list of strings; `found.value.fact` does not compile.
- **`thread`**: the conversation up to this answer. Pass it to a later step to carry on, with the same agent. A thread never changes, so after a [send back](#asking-a-person) the conversation goes on from the answer before the discarded one. Two steps may carry on from one answer; neither sees the other. A thread belongs to its run.

### Whose account answers

`instanceId` is a provider you set up on the workbench's Providers page, by its id. Each has its own login, address and default model, so you can use two accounts of one provider side by side. A built-in provider's id, such as `claude` or `codex`, is its first account.

Everything but the prompt can be left out. What is closest to the step decides:

1. the step's own `instanceId`, `model`, `reasoning` and `options`
2. what the arm sets for this agent
3. the agent's definition
4. the arm's `provider`, `model` and `reasoning`
5. `claude`, with its default model

Settings merge one by one, so a line can change the reasoning and keep the model.

- **`reasoning`** is how much the model thinks: `none`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. The scale is the same for every provider, but each model has only some of the levels.
- **`options`** are other settings the model declares, by their ids, such as `{ fastMode: true }`.

A model belongs to its instance and options to their model. When a line names another instance or model, those from further down are dropped. `reasoning` stays.

A setting that the model does not have fails the step with `agent_setting_unsupported` before anything is spent, and the message says what the model takes. So does setting `reasoning` and the option behind it to different things. The run keeps the settings each step really used.

The step goes to a worker that has the instance: it needs the capability `agent:<instanceId>`. A worker offers every provider that is turned on, set up, and has its program on that machine, and looks again while it runs. All of them share its worker queue `agent` (or `agent-bridge`), and a worker without that queue asks no agents. A queue such as `agent:claude-work=1` gives one instance a limit of its own.

When a thread is carried on by a machine that does not have the agent's conversation, or after the run's folder is gone, the agent is told what was said before.

### Agents you run in T3 Code

If you use [T3 Code](https://github.com/pingdotgg/t3code), it can run the agent with the logins it has. Give the agent `type: "t3"`, the id of one of T3's provider instances, and a model of that instance. The types ask for both:

```ts
const Writer = Agent("writer", { type: "t3", instanceId: "codex", model: "gpt-5.5", reasoning: "high" });
```

A step's own settings and an arm can say the same. T3 Code must be running on the worker's machine. There is nothing to sign in to: the first turn pairs Factorify with it, using T3's own `t3` program. Each conversation is a thread that you can watch in T3, in a project for the run's folder. The project is removed after the folder is.

- The thread runs in T3's strictest mode, "Supervised", and nobody is there to approve anything. One that asks for approval, or asks a question, is stopped and fails the step.
- To Factorify, `type: "t3"` is short for its instance `t3` with the model `codex/gpt-5.5`, which is what a run shows. To use a second T3 Code on the machine, add a provider with the protocol `t3-mcp` and that T3's folder as its home path, and name it as a plain `instanceId` with such a model.
- T3's models are listed after the first turn. T3 lists a few of each instance. An arm can change the settings of another one only when you have marked it as a favourite in T3.
- T3 does not report tokens or cost, so a run shows none, and its budgets do not count what T3's logins use.

### Tools of your own

Give an agent functions of your workflow, and it can call them while it answers:

```ts
const lookUpPrice = Tool("look_up_price", {
  description: "The price of a product",
  input: Schema.Struct({ sku: Schema.String }),
  run: ({ sku }) => prices.find(sku), // an Effect that answers with text
});

const Writer = Agent("writer", { instanceId: "claude", tools: [lookUpPrice] });

yield* agent("draft", { agent: Writer, prompt: "Write an offer for A1." });
yield* agent("check", { prompt: "Are the prices right?", tools: [lookUpPrice] }); // for this step only
```

- **`input`** is an object. What the agent sends is checked against it first, so `run` gets typed values. For an answer that is not text, give its schema as `output`.
- **`run`** may do what a step's handler may: run a command, publish a file, ask another agent. When it fails, the agent is told why and goes on. Its time counts as the agent's, and it is stopped with the agent.
- **A tool may be called twice**, by the agent or because the step is tried again. One that changes something must be safe to repeat. A finished step calls nothing again.
- A name has letters, digits and `_`, at most 40. An agent's own tools and a step's go together, so no two may have one name.
- A `thread` carried on has only the tools its own step gives.
- An arm cannot change tools. A run shows their names under each step.

Not every agent can be given tools. The step then fails before the agent starts, and says which agent it was:

| Agent | Tools |
| --- | --- |
| Claude Code, Codex, pi, OpenCode | Yes |
| A service with OpenAI's chat API | Yes, if its model can call functions |
| Cursor, Kiro, Antigravity, T3 Code | No |

An agent may use these tools and nothing else that it could not use without them.

### Trying other agents

An arm can change an agent's settings by its name, so the bandit can find out what does a job best, without a change to the workflow. List the agents on the factory. These arms compare two models for the researcher, and two settings of one of them:

```ts
defineFactory({
  // ...
  agents: [Researcher, Writer],
  arms: [
    { slug: "opus-high", config: {} }, // as the agent is defined
    { slug: "opus-low", config: { agents: { researcher: { reasoning: "low" } } } },
    { slug: "sonnet-high", config: { agents: { researcher: { model: "sonnet" } } } },
  ],
});
```

An arm can set `instanceId`, `model`, `reasoning`, `options` and `instructions`. A name that is not in the list does not compile. A run whose arm has settings that cannot be read fails with `arm_malformed`.

The control plane also refuses such an arm before it runs: one that names an agent the factory does not list, or a setting that the agent's model did not offer when a worker last reported the models. An arm in a vertical's file is then skipped with a warning at start. A model that is not in the report is accepted, but only without settings, unless its provider says which ones all its models take.

In the workbench, a run shows for each step the agent, the instance, the model and the settings it was given. Under Bandits, **Edit** sets the agents of an arm from the reported models. It saves a new arm, because the results of the old one belong to its settings.

### Better instructions from runs that went wrong

Name the agents whose instructions may be improved, and what must stay as it is:

```ts
defineFactory({
  // ...
  agents: [Researcher, Writer],
  improve: { agents: ["writer"], keep: ["Answer in Markdown"] },
});
```

This does nothing until [GEPA is switched on](SETTINGS.md#better-instructions-gepa). Then an agent can be asked to read recent runs of an arm that were judged below the pass mark or stopped by a hard blocker, sent back or rejected by a reviewer, or marked bad by a person. It sees the verdicts, the notes and what the agent wrote, next to a few runs that did well.

Why a run failed teaches nothing by itself. A crash, a rate limit and a `StepError` of your own look the same afterwards, so none of them is read. If your workflow checks the work with code, such as a limit on words, give the result as a verdict: `judge` takes a [handler](#judging-and-doing-it-again) that answers with a score. The rubric's criteria always stay, so `keep` is for the rest.

The answer is a new candidate arm: the same settings, with new `instructions` for that one agent. With more than one agent in the list, they take turns.

### An agent inside a larger step

`askAgent` takes the same options without a name, for a handler that does other work too. List the agent in `needs`, so the step goes to a worker that has it:

```ts
const cover = yield* step(
  "cover",
  { needs: [Writer] },
  Effect.gen(function* () {
    const { value } = yield* askAgent({ agent: Writer, prompt: "Describe a cover image in one line." });
    return yield* command(["draw", value]);
  }),
);
```

### Stages as functions

Write each stage as a function, and what it needs is in its parameters. Handing `draft` anything but facts does not compile:

```ts
const research = (topic: string) => agent("research", { agent: Researcher, prompt: `Facts about ${topic}`, returns: Facts });
const draft = ({ facts }: typeof Facts.Type) => agent("draft", { agent: Writer, prompt: `Write from: ${facts.join("; ")}` });

const found = yield* research("tides");
yield* draft(found.value);
```

## Steps at the same time

Use Effect's own concurrency:

```ts
const drafts = yield* Effect.forEach([1, 2, 3], (n) => agent(`draft-${n}`, { prompt: `Version ${n}: ${brief}` }), {
  concurrency: 3,
});
```

They all run on the worker that holds the run, as far as its worker queues have room. To spread work over several machines, use [child runs](#child-runs).

## Judging, and doing it again

`judge` is a step that scores the work. Ask an agent, with the options of `agent`; it is told how to give its verdict. You get back `score` (0 to 100), `blockers`, `note` (what to change, as text) and `passed`, which is true when the score reaches the pass mark and nothing blocks.

Rework is a loop:

```ts
const Critic = Agent("critic", { instanceId: "claude-work" });
const check = (n: number, text: string) => judge(`judge-${n}`, { agent: Critic, prompt: `Is this clear and true?\n\n${text}` });

let draft = yield* agent("draft-1", { agent: Writer, prompt: brief });
let verdict = yield* check(1, draft.value);
for (let n = 2; n <= 3 && !verdict.passed; n++) {
  draft = yield* agent(`draft-${n}`, { thread: draft.thread, prompt: `Change this:\n${verdict.note}` });
  verdict = yield* check(n, draft.value);
}
```

To judge with code, give a `handler` that answers with `{ score, blockers?, problems? }`, or prints that as JSON:

```ts
yield* judge("links", { handler: command(["check-links", "article.md"]) });
```

If the last verdict turned the work down and nobody approved it since, the run ends as failed, whatever the workflow returns. The work is kept, so you can still read it.

### By criterion

Models are poor at arithmetic. With `by: "criterion"` the judge gives no total. It gives each criterion of the factory's rubric a score, says whether the work passed it, and names what decided that:

```ts
const verdict = yield* judge("eval", { agent: Critic, prompt: draft.value, by: "criterion" });
// verdict.criteria: [{ id: "true", score: 40, passed: false, evidence: "The date is wrong" }]
```

The rest is calculated: `score` is the mean by the criteria's `weight`, to one decimal, and `blockers` counts the failed ones that are a `hardBlocker`. `note` holds the label and the evidence of each that failed. The agent is told the criteria, so leave them out of the prompt. A run's page lists the results under the step.

An answer that leaves out a criterion, or makes one up, is tried again. A rubric without criteria fails the step before anything is asked. A `handler` answers with `{ criteria: [...] }`.

## Asking a person

```ts
yield* humanReview("approve", { rewindTo: "draft-1", show: draft.value });
```

The run is put down until someone answers, and no worker is held up meanwhile. `show` is what the reviewer sees. They can:

- **Approve.** The workflow carries on.
- **Reject.** The run ends there.
- **Send it back**, with a note, to `rewindTo` or another finished step.

Sending a run back to step X forgets X and everything that started after X finished, because only that can have used its result. Everything else keeps its saved value. X then runs again. `agent` adds the reviewer's note and the previous version to its prompt; your own handlers find both in `StepContext` as `feedback`.

With `approvalMode: "auto_approve"` on the factory, a review passes by itself when the last verdict reached the pass mark with no blockers, or when nothing judged the work. Set `autoApproveMinScore` to ask for that score instead; then work without a score waits for a person.

To score a run after it finished, record the metric `score`:

```sh
pnpm factorify cp runs.recordMetric --runId run_abc123 --json '{"metricKey":"score","value":82,"unit":"score","source":"manual"}'
```

## Rewarding what happened afterwards

A run that passed earns its arm its score, and the bandit prefers the arms that earn most. To count how the work did in the world too, give the factory a `reward`. It is off without one:

```ts
defineFactory({
  // ...
  reward: {
    scoreWeight: 1,
    metrics: [
      { metric: "read_to_end", weight: 2, afterHours: { from: 20, to: 30 } }, // in percent: 100 earns everything
      { metric: "signups", weight: 1, hitAt: 5 }, // everything from 5 on, nothing below
      { metric: "views", weight: 1, fullMarkAt: 10_000 }, // half of it earns half
    ],
  },
});
```

The reward is the weighted mean, from 0 to 1. Record each metric as above, under its name, with `observedAt` when it was measured earlier. Of several measurements the latest `observedAt` counts. `afterHours` keeps young and old runs comparable: it goes by the measurement's `lagHours`, or else by the hours since the run passed.

A metric that is not in yet is left out of the mean, and while nothing the formula counts is known the run earns what it would without one. Each time a metric comes in, the run's reward is calculated again and its arm corrected by the difference. The formula is the one the factory has at that moment. Runs from before a change keep what they earned until something new is recorded. A failed run earns 0 whatever its metrics say.

When a passed or reviewed run goes back and does finished work again, what was measured before that moment was about the old work and no longer counts, so record a late measurement with its `observedAt`. Resuming a run to try only what failed keeps what was measured.

A formula that makes no sense is left out with a warning when the control plane starts.

## Waiting

```ts
yield* sleep("cooldown", "3 hours");
const reply = yield* waitForSignal("reply", Schema.Struct({ ok: Schema.Boolean }));
```

A waiting run holds no worker, however long it takes, and a restart does not lose the time that has passed. The control plane looks for waits that are over every `heartbeat_interval_sec` (15 seconds by default), so a run may wake that much late. Send a signal with the name the workflow waits for. One that comes early is kept until the workflow asks:

```sh
pnpm factorify cp signals.send --runId <runId> --signalName reply --payloadJson '{"ok":true}'
```

To give up after a while, race the two:

```ts
const answered = yield* Effect.raceFirst(
  waitForSignal("reply", Reply).pipe(Effect.as(true)),
  sleep("give-up", "2 days").pipe(Effect.as(false)),
);
```

## Child runs

```ts
const clip = yield* runChild("clip", clipWorkflow, { factoryId: "clips", title: "Opening", input: { scene: 1 } });
```

This queues a run of another factory, waits for it and gives you what it returned: plain JSON, or whatever the `output` schema of `clipWorkflow` says when it has one. `factoryId` names the factory whose workflow is `clipWorkflow`. Any worker may take it, so ten children started at the same time can run on ten machines. If the child fails, `runChild` fails.

## Files

Steps on one machine share a folder for the run. Commands and agents start in it, and your own handlers find it as `tools.folder`.

**Do not count on a file from an earlier step.** If the run moved to another worker, the folder starts empty. Make and publish a file in the same step, and pass on what `publishFile` returned, for which the SDK has the schema:

```ts
const film = yield* step(
  "film",
  { needs: ["render"], success: ArtifactSchema },
  command(["./film.sh", "film.mp4"]).pipe(Effect.andThen(publishFile("film.mp4"))),
);
return film; // the film is now the run's result
```

`publishFile` answers with `{ uri, sha256, mimeType, bytes }`. Files go to your R2 bucket, or without one to the control plane's artifacts folder. Hand the address on as it is, for example as a reference of `generate`, and do not open it yourself: the file may [move to R2](SETTINGS.md#where-finished-files-go) once the run is over.

## Images, video and sound

```ts
import { generate } from "@tx-agent-kit/sdk";
import { elevenMultilingualV2 } from "@tx-agent-kit/media-elevenlabs";

const voice = { voiceId: "your-voice", speed: 1.05 };
const first = yield* generate("first", { kind: "audio", model: elevenMultilingualV2, prompt: opening, options: voice });
const second = yield* generate("second", { kind: "audio", model: elevenMultilingualV2, prompt: ending, continueFrom: [first], options: voice });
```

`generate` is a whole step, like `agent`. It answers with the published file, `{ uri, sha256, mimeType, bytes }`, and with `model`, `requestId` and `costMillicents`.

- **`references`** are files for the model to use. Each has a `kind` (`image`, `video` or `audio`), a `role` that says what it is for, such as `first-frame`, `subject`, `style`, `motion`, `lip-sync` or `voice`, and a `uri` or the `artifact` of an earlier step. Some models also take a `strength` from 0 to 1.
- **`continueFrom`** carries on from earlier work: what `generate` answered, or the provider's request ids.
- **`durationSec`, `aspectRatio` and `seed`** are the same for every model that has them. A model's own settings go in `options`, and your editor knows them.
- **What the model does not take is refused** before anything is spent, with the models of the same provider that do take it. Nothing is left out quietly.

Money is safe across crashes. The provider's id of a job is saved as soon as there is one, so a step that is repeated collects the job it paid for. When a run is sent back to the step, a new job starts. The reviewer's note is not added to the prompt, since a voice would read it out: if you want it there, use `generateMedia` with `feedback` from `StepContext`.

`generateMedia` takes the same options without a name, for a handler that does other work too. Give that step `needs: ["media:elevenlabs"]` and a `success` schema for what it answers with, such as `GeneratedMediaSchema`.

The call is refused if its estimated cost would take the run over its limit. The run is then charged what the provider says it cost, or the estimate when it does not say.

ElevenLabs is the only provider so far: speech, sound effects and music. A worker offers it when it has `ELEVENLABS_API_KEY`, as the capability `media:elevenlabs`, and `generate` goes to such a worker.

## When a step fails

- **For now.** The handler fails with `new StepError({ signature, message, retryable: true })`, or a command exits with code 75. The run goes back in its queue and the step is tried again later, up to `max_attempts` in the `[retry]` settings (5 by default). Steps that finished are not repeated. Provider rate limits work this way without your help.
- **For good.** Any other failure, or the last retry, becomes a `StepFailed` with `step`, `signature` and `message`. The run fails unless you catch it:

```ts
const cover = yield* step("cover", drawCover).pipe(Effect.catchTag("StepFailed", () => Effect.succeed(null)));
```

A failure you caught is saved like a result, so the step fails the same way on every replay. You can run a failed run again: finished steps keep their values and failed ones get another try.

`signature` is a short name for the kind of failure, such as `voice_quota`. When the same one keeps coming back, you get an alert and the queue runs one at a time until a run passes, so leave ids and times out of it.

With [`[adaptive_queues]`](SETTINGS.md#run-queues-that-find-their-own-limit) on, the signature also tells the queue to run less at once. That takes one of these in it, as whole words: `rate_limit`, `overloaded`, `out_of_memory`, `timeout` or `unreachable`. While such a failure will be tried again, it does not count as a failure that keeps coming back:

```ts
return yield* new StepError({ signature: "renderer_overloaded", message, retryable: true });
```

## Not doing things twice

A finished step never runs again. A step that was under way when a worker crashed **does**. For anything that costs money or that others can see, pass `idempotencyKey` from `StepContext` to the service. It is `<runId>/<step name>`, the same on every try, so the service can tell a repeat from a new request.

`generate` takes care of this itself. Keep each such call in a step of its own. Two paid calls in one step are both repeated when the second one fails.

## Code between steps

The worker calls your function from the top every time it takes up the run: after a wait, a retry, a crash or a move. Finished steps answer at once, but **the code between them runs again each time**. It must therefore do the same thing each time:

| Do not, between steps | Instead |
| --- | --- |
| Read the clock: `Date.now()`, `new Date()` | Read it in a step with `success: Schema.Number`, and return it |
| Use randomness: `Math.random()`, `randomUUID()` | Choose in a step and return the choice |
| Read a file, a setting or a web page | Read it in a step |
| Write a file, send a message, spend money | Do it in a step |

Loops, conditions and arithmetic on saved values are fine. That is what this code is for: deciding which step comes next.

## Changing a workflow

A run keeps the workflow name and version it was created with. Once a workflow has runs under way, ask whether a replay of an old run would still make sense with your change.

**Safe under the same version:** rewording a prompt or fixing a handler. Finished steps keep their old values and later steps use the new code.

**Needs a new version:** renaming, adding, removing or reordering steps, or changing what a step returns. Copy the old one, raise `version` on the new one, point the factory at it, and list the old one under `previousWorkflows`:

```ts
const noteV1 = workflow("note", { version: 1, input: Topic }, oldCode);
const note = workflow("note", { version: 2, input: Topic }, newCode);

defineFactory({ id: "notes", workflow: note, previousWorkflows: [noteV1] /* and the rest as before */ });
```

New runs use version 2. Runs of version 1 go on with version 1, on any worker that has it: `factorify worker start` registers both. **Keep the old one listed until its runs have all ended.** Without it they wait in the queue. Then delete it.

## Testing without a server

`@tx-agent-kit/sdk/testing` runs a workflow in memory, by the rules of the real thing. You play the agent and the reviewer:

```ts
import { testWorkflow } from "@tx-agent-kit/sdk/testing";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { note } from "./index";

it("writes from the facts it was given", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const test = yield* testWorkflow(note, {
        input: { topic: "tides" },
        agent: { facts: "The moon pulls the sea.", write: ({ prompt }) => `Wrote: ${prompt}` },
      });
      expect(test.state()).toMatchObject({ status: "finished", value: expect.stringContaining("The moon pulls the sea.") });
    }),
  ));
```

`agent` answers by the name of a step or of an agent, with text, data or a function; one function for all of them works too. `test.asked()` lists what was asked, with the `agent`, `instanceId`, `model`, `reasoning`, `options`, `thread` and `tools` of each question. Your function can call a tool as the agent would: `tools[0].call({ sku: "A1" })` is an Effect that answers with `{ text, isError }`.

Answer commands with `command`, published files with `file` and `generate` with `media`, which may say the `path`, `requestId` and `costMillicents`. `testWorkflow` puts together `memoryRun`, a journal in memory, and `testHost`, a machine that answers from the test. Both are exported too. When the run waits, `test.state()` says for what, and you carry it on with `approve`, `sendBack`, `signal`, `finishChild`, `failChild` or `passTime`. Each one replays the workflow from the top, as a worker would.

Save it as `verticals/notes/index.test.ts` and run `pnpm vitest run verticals/notes`. The [example's tests](../verticals/example/index.test.ts) cover rework and review.

## Starting a worker

A worker is a process that connects out to the control plane, asks for runs and carries them out. You never call it: queue runs through the control plane, from the CLI, the workbench, a schedule, a webhook or the API, and any worker that has the workflow picks them up.

```sh
pnpm factorify worker start
```

It loads every vertical in `verticals/` (or `FACTORIFY_VERTICALS_DIR`) and takes runs of the workflows it finds. The control plane loads the same folder to know which factories exist, so both need your vertical. Restart both after you change it.

To choose the workflows yourself, start the worker from a script:

```ts
import { createWorker } from "@tx-agent-kit/worker";
import { Effect, Fiber } from "effect";
import { note } from "./index";

const worker = Effect.runFork(
  createWorker({ url: "http://127.0.0.1:4310", workflows: [note], queues: { agent: 2 } }).run(),
);
// Stop taking work, and finish or hand back what is under way.
process.once("SIGINT", () => Effect.runFork(Fiber.interrupt(worker)));
```

`loadWorkflows("verticals")`, from the same package, answers with the workflows `factorify worker start` would take, to add yours to. `token`, `name`, `capabilities`, `artifactsRoot`, `r2` and `media` are optional. `media: mediaFromEnv(process.env)` takes the media providers whose key is set, as `factorify worker start` does. Two workers on one machine need different names. Two different workflows with the same name and version stop the worker from starting.

A worker on another machine sets `FACTORIFY_CONTROL_PLANE_URL` and `FACTORIFY_WORKER_TOKEN`. What it may do at once is set in [`FACTORIFY_QUEUES`](SETTINGS.md#worker-queues).

### Run it as a service

Let the service manager run the command from a checkout that has your verticals, with its settings in a file only that user can read. For systemd:

```ini
[Unit]
Description=Factorify worker
After=network-online.target

[Service]
WorkingDirectory=/opt/factorify
EnvironmentFile=/etc/factorify/worker.env
ExecStart=/usr/bin/node --import tsx apps/cli/src/factorify-cli.ts worker start
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

With launchd, use the same command with `KeepAlive` and `RunAtLoad`. `PATH` must have the agent programs that the steps ask for.

- **Restart it always.** The worker ends with 1 when it cannot start, also when the control plane is not up yet. Once it runs, it waits by itself for a control plane that went away.
- **Stop it with SIGTERM.** It finishes what it can in a few seconds, hands back the rest and ends with 0.
- **Keep its id.** The id comes from the machine's name and `FACTORIFY_WORKER_NAME`. Set `FACTORIFY_WORKER_ID` when either may change.

`pnpm factorify worker start --help` lists the other settings.

## Going further

- [The example](../verticals/example/index.ts): research, draft, judge, review, publish.
- [The exact rules](tx/design/typed-workflow-invariants.md) for replay, waiting, rewinding and versions.
- Workflows are built on `effect/workflow`, and you can use it inside yours. An `Activity` is a step, a `DurableDeferred` a signal and a `DurableClock` a timer. `Workflow.withCompensation` undoes a finished step when the workflow later fails.
