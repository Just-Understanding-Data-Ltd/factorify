# Writing workflows

A *factory* does one kind of work over and over: write an article, cut a clip, check a report. Its *workflow* is the function that does the work once. Each item you queue becomes a *run*, and a *worker* on one of your machines carries it out by calling that function.

You write the function in TypeScript with [Effect](https://effect.website) and `@tx-agent-kit/sdk`. Anything you put in a named *step* is done once and remembered, so a run survives crashes, restarts, days of waiting and a move to another machine.

## The smallest workflow

Your own work lives in `verticals/<your-name>/`, which git ignores. Put this in `verticals/notes/index.ts`:

```ts
import { agent, defineFactory, definePlugin, step, workflow } from "@tx-agent-kit/sdk";
import { Effect, Schema } from "effect";

export const note = workflow("note", { version: 1, input: Schema.Struct({ topic: Schema.String }) }, (input) =>
  Effect.gen(function* () {
    const facts = yield* step("facts", agent({ prompt: `List five facts about ${input.topic}.` }));
    return yield* step("write", agent({ prompt: `Write a short note from these facts only:\n${facts}` }));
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
- **Values** are text, which is what agents and commands answer with. For anything else give a `success` schema: `Schema.Number`, `Schema.Json` or one of your own. A replay checks the saved value against it. A value may take up at most 262,144 characters as JSON, so put large output in a [file](#files).
- **`needs`** lists the lanes the step takes room in. If this worker lacks one, or has no room and nothing else of the run to do, the whole run moves to a worker that can take it.
- Steps and waits go between steps, never inside a handler.

Some handlers are ready to use:

| Handler | What it does |
| --- | --- |
| `agent({ prompt, provider?, model?, timeoutSec? })` | Asks a coding agent and answers with its text. The provider is the arm's `provider`, or `claude` |
| `command(["ffmpeg", "-i", "in.mp4", "out.mp4"], { stdin?, timeoutSec? })` | Runs a program, without a shell, and answers with what it printed |
| `generate({ kind, model, prompt?, references?, continueFrom?, ... })` | Has a model make an image, a video or sound, publishes it and answers with the file. See [Images, video and sound](#images-video-and-sound) |
| `publishFile("out.mp4")` | Publishes a file and answers with its address and hash |

An agent takes a slot in the `agent-bridge` lane when you say so: `step("write", { needs: ["agent-bridge"] }, agent(...))`.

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

## Typed values from step to step

A step's result has the type its handler returns, so the next step is checked against it. Write each step as a function and what it needs is in its parameters:

```ts
const Facts = Schema.Struct({ facts: Schema.Array(Schema.String), sources: Schema.Int });

const research = (title: string) => step("research", agentJson(Facts, { prompt: `Facts about ${title}` }));
const draft = (from: typeof Facts.Type) => step("draft", agent({ prompt: `Write from: ${from.facts.join("; ")}` }));

const found = yield* research(topic.title);
yield* draft(found);
```

`agent` answers with text. `agentJson` tells the agent the shape to answer in, checks the answer against the schema and gives you the typed value; an answer that does not fit is tried again. Handing `draft` anything but facts does not compile.

## Steps at the same time

Use Effect's own concurrency:

```ts
const drafts = yield* Effect.forEach([1, 2, 3], (n) => step(`draft-${n}`, agent({ prompt: `Version ${n}: ${brief}` })), {
  concurrency: 3,
});
```

They all run on the worker that holds the run, as far as its lanes have room. To spread work over several machines, use [child runs](#child-runs).

## Judging, and doing it again

`judge` is a step that scores the work. Its handler answers with JSON: `{"score": 0 to 100, "blockers": 0, "problems": ["what to change"]}`. You get back a verdict with `score`, `blockers`, `note` (the problems as text) and `passed`, which is true when the score reaches the pass mark and nothing blocks.

Rework is a loop:

```ts
let draft = yield* step("draft-1", agent({ prompt: brief }));
let verdict = yield* judge("judge-1", agent({ prompt: `${criteria}\n\n${draft}` }));
for (let n = 2; n <= 3 && !verdict.passed; n++) {
  draft = yield* step(`draft-${n}`, agent({ prompt: `${brief}\n\nYour last version:\n${draft}\n\nChange this:\n${verdict.note}` }));
  verdict = yield* judge(`judge-${n}`, agent({ prompt: `${criteria}\n\n${draft}` }));
}
```

If the last verdict turned the work down and nobody approved it since, the run ends as failed, whatever the workflow returns. The work is kept, so you can still read it.

## Asking a person

```ts
yield* humanReview("approve", { rewindTo: "draft-1", show: draft });
```

The run is put down until someone answers, and no worker is held up meanwhile. `show` is what the reviewer sees. They can:

- **Approve.** The workflow carries on.
- **Reject.** The run ends there.
- **Send it back**, with a note, to `rewindTo` or another finished step.

Sending a run back to step X forgets X and everything that started after X finished, because only that can have used its result. Everything else keeps its saved value. X then runs again. The ready-made `agent` adds the reviewer's note and the previous version to its prompt; your own handlers find both in `StepContext` as `feedback`.

With `approvalMode: "auto_approve"` on the factory, a review passes by itself when the last verdict scored at least `autoApproveMinScore` with no blockers. Work that nothing judged always waits for a person.

## Waiting

```ts
yield* sleep("cooldown", "3 hours");
const reply = yield* waitForSignal("reply", Schema.Struct({ ok: Schema.Boolean }));
```

A waiting run holds no worker, however long it takes. Send a signal with the name the workflow waits for. One that comes early is kept until the workflow asks:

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

`publishFile` answers with `{ uri, sha256, mimeType, bytes }`. Files go to your R2 bucket, or without one to the control plane's artifacts folder.

## Images, video and sound

```ts
import { generate, GeneratedMediaSchema, step } from "@tx-agent-kit/sdk";
import { elevenMultilingualV2 } from "@tx-agent-kit/media-elevenlabs";

const voice = { voiceId: "your-voice", speed: 1.05 };
const made = { success: GeneratedMediaSchema };
const first = yield* step("first", made, generate({ kind: "audio", model: elevenMultilingualV2, prompt: opening, options: voice }));
const second = yield* step(
  "second",
  made,
  generate({ kind: "audio", model: elevenMultilingualV2, prompt: ending, continueFrom: [first], options: voice }),
);
```

It answers with the published file, `{ uri, sha256, mimeType, bytes }`, and with `model`, `requestId` and `costMillicents`.

- **`references`** are files for the model to use. Each has a `kind` (`image`, `video` or `audio`), a `role` that says what it is for, such as `first-frame`, `subject`, `style`, `motion`, `lip-sync` or `voice`, and a `uri` or the `artifact` of an earlier step. Some models also take a `strength` from 0 to 1.
- **`continueFrom`** carries on from earlier work: what `generate` answered, or the provider's request ids.
- **`durationSec`, `aspectRatio` and `seed`** are the same for every model that has them. A model's own settings go in `options`, and your editor knows them.
- **What the model does not take is refused** before anything is spent, with the models of the same provider that do take it. Nothing is left out quietly.

Money is safe across crashes. The provider's id of a job is saved as soon as there is one, so a step that is repeated collects the job it paid for. When a run is sent back to the step, a new job starts. The reviewer's note is not added to the prompt, since a voice would read it out: use `feedback` from `StepContext` if you want it there.

The call is refused if its estimated cost would take the run over its limit. The run is then charged what the provider says it cost, or the estimate when it does not say.

ElevenLabs is the only provider so far: speech, sound effects and music. A worker offers it when it has `ELEVENLABS_API_KEY`, as the capability `media:elevenlabs`. On any other worker the run is handed on to one that has it, and you can say so at once with `step("first", { needs: ["media:elevenlabs"] }, ...)`.

## When a step fails

- **For now.** The handler fails with `new StepError({ signature, message, retryable: true })`, or a command exits with code 75. The run goes back in its queue and the step is tried again later, up to `max_attempts` in the `[retry]` settings (5 by default). Steps that finished are not repeated. Provider rate limits work this way without your help.
- **For good.** Any other failure, or the last retry, becomes a `StepFailed` with `step`, `signature` and `message`. The run fails unless you catch it:

```ts
const cover = yield* step("cover", drawCover).pipe(Effect.catchTag("StepFailed", () => Effect.succeed(null)));
```

A failure you caught is saved like a result, so the step fails the same way on every replay. You can run a failed run again: finished steps keep their values and failed ones get another try.

`signature` is a short name for the kind of failure, such as `voice_quota`. A queue pauses itself when the same one keeps coming back, so leave ids and times out of it.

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
        agent: ({ prompt }, step) => (step === "facts" ? "The moon pulls the sea." : `Wrote: ${prompt}`),
      });
      expect(test.state()).toMatchObject({ status: "finished", value: expect.stringContaining("The moon pulls the sea.") });
    }),
  ));
```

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
  createWorker({ url: "http://127.0.0.1:4310", workflows: [note], lanes: "agent-bridge=2" }).run(),
);
// Stop taking work, and finish or hand back what is under way.
process.once("SIGINT", () => Effect.runFork(Fiber.interrupt(worker)));
```

`loadWorkflows("verticals")`, from the same package, answers with the workflows `factorify worker start` would take, to add yours to. `token`, `name`, `capabilities`, `artifactsRoot`, `r2` and `media` are optional. `media: mediaFromEnv(process.env)` takes the media providers whose key is set, as `factorify worker start` does. Two workers on one machine need different names. Two different workflows with the same name and version stop the worker from starting.

A worker on another machine sets `FACTORIFY_CONTROL_PLANE_URL` and `FACTORIFY_WORKER_TOKEN`. What it may do at once is set in [`FACTORIFY_LANES`](../README.md#start-a-worker).

## Going further

- [The example](../verticals/example/index.ts): research, draft, judge, review, publish.
- [The exact rules](tx/design/typed-workflow-invariants.md) for replay, waiting, rewinding and versions.
- Workflows are built on `effect/workflow`, and you can use it inside yours. An `Activity` is a step, a `DurableDeferred` a signal and a `DurableClock` a timer. `Workflow.withCompensation` undoes a finished step when the workflow later fails.
