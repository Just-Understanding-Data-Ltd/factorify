# Factorify

> **The factory must grow.** The motto of [Factorio](https://www.factorio.com) players, and ours.

You write the job once as code. Factorify makes the thing, checks it and shows it to you. Then it uses your verdict and the real-world result to choose how to make the next one. It runs on your own machines, with the agent logins you already have.

It's one loop with four parts:

| Part | What it does | You may know it from |
| --- | --- | --- |
| **Make** | Runs [the workflow](#a-workflow) and saves every finished step, so none of them is paid for twice | Temporal |
| **Judge** | Automatic checks and [your own review](docs/WORKFLOWS.md#asking-a-person), in one place | Braintrust, Label Studio |
| **Learn** | [Variants](#make-your-own-factory) compete, and the better ones get more of the work | A/B testing tools |
| **Repair** | [A supervisor](docs/WORKFLOWS.md#a-supervisor) fixes the code when something goes wrong | A coding agent you babysit |

Factorify is a self-hosted control plane, a worker and a web workbench, built on [Effect](https://effect.website). It suits work that takes several steps, costs money or time, and needs checking, such as articles, reports, coding tasks, data processing and video.

> **Status: early.** Everything on this page runs today. See [what works today](#what-works-today) for the gaps.

## A workflow

```typescript
import { Agent, agent, ArtifactSchema, command, humanReview, publishFile, step, workflow } from "@factorify/sdk";
import { Effect, Schema } from "effect";

const Writer = Agent("writer", { instanceId: "claude", reasoning: "high" });

export const film = workflow("film", { version: 1, input: Schema.Struct({ topic: Schema.String }) }, ({ topic }) =>
  Effect.gen(function* () {
    const script = yield* agent("script", { agent: Writer, prompt: `Write a one-minute script about ${topic}.` });
    yield* humanReview("approve", { rewindTo: "script", show: script.value });
    return yield* step(
      "render",
      { needs: ["gpu:heavy"], success: ArtifactSchema },
      command(["./film.sh"], { stdin: script.value }).pipe(Effect.andThen(publishFile("film.mp4"))),
    );
  }),
);
```

If the worker crashes during `render`, the run carries on from `render`: the script is not written or paid for again. If the reviewer sends it back, the writer gets their note and the run repeats from `script`. Waiting for a person takes up no worker.

[Writing workflows](docs/WORKFLOWS.md) covers the rest: typed results, parallel steps, judges, timers, signals, child runs, images, video and sound, versions, and testing without a server.

### Agents and their tools

`instanceId` names the agent that answers: Claude Code, Codex, pi and [others](docs/WORKFLOWS.md#whose-account-answers), on the logins you already have. The model, its reasoning and its other settings can differ for every step. If you use T3 Code, it can [run the agent for you](docs/WORKFLOWS.md#agents-you-run-in-t3-code):

```typescript
const Reviewer = Agent("reviewer", { type: "t3", instanceId: "codex", model: "gpt-5.5" });
```

An agent can call functions of yours while it answers:

```typescript
const lookUpPrice = Tool("look_up_price", {
  description: "The price of a product",
  input: Schema.Struct({ sku: Schema.String }),
  run: ({ sku }) => prices.find(sku), // an Effect that answers with text
});

yield* agent("offer", { agent: Writer, prompt: "Write an offer for A1.", tools: [lookUpPrice] });
```

This works with Claude Code, Codex, pi, OpenCode and services with OpenAI's chat API. With [any other agent](docs/WORKFLOWS.md#tools-of-your-own) the step fails and says so.

## Quick start

You need Node 24 and [pnpm](https://pnpm.io).

```sh
git clone https://github.com/Just-Understanding-Data-Ltd/factorify.git
cd factorify
pnpm install
pnpm --filter @factorify/workbench build
pnpm factorify:local
```

Open <http://127.0.0.1:4310>. In a second terminal, start a worker:

```sh
pnpm factorify worker start
```

In a third, queue a run of the example factory, which uses your own Claude Code login:

```sh
export FACTORIFY_URL=http://127.0.0.1:4310
pnpm factorify cp queues.push --queueId default \
  --json '{"factoryId":"example-editorial","items":[{"title":"Why rivers bend","payloadJson":"{}"}]}'
pnpm factorify runs list
```

It gathers facts, writes a draft, has the draft checked, and waits for your approval in the workbench.

## Keep it running

```sh
pnpm factorify install control-plane   # a service of launchd or systemd on this machine
pnpm factorify install worker
pnpm factorify status                  # the control plane, each machine and the queues
pnpm factorify update                  # the newest version, and how to go back
```

`pnpm factorify` lists every command, and `--help` after one says more. [Updating](docs/ARCHITECTURE.md#updating) says what an update does and how to undo it.

## Make your own factory

A *factory* is a workflow plus what is needed to run it well: a scoring rubric, who approves the work, and *arms*, the variants to compare. Copy [`verticals/example`](verticals/example/index.ts) to `verticals/<your-name>/`, rename what is in it, and restart the control plane and the worker.

Every folder in `verticals/` except the example is git-ignored, so your prompts and rules stay private. See [verticals](verticals/README.md).

They can also live [in a project of your own](docs/WORKFLOWS.md#in-a-project-of-your-own), with your own worker script.

## Workers

A worker connects out to the control plane and asks for work, so it can run on any machine that can reach it. `pnpm factorify worker start` takes every workflow in `verticals/`. To choose them in code:

```typescript
import { createWorker } from "@factorify/worker";
import { Effect } from "effect";

Effect.runFork(createWorker({ url: "http://127.0.0.1:4310", workflows: [film], queues: { agent: 2, "gpu:heavy": 1 } }).run());
```

`run()` is an Effect that works until it is interrupted, or fails when the worker is too old for its control plane. [Starting a worker](docs/WORKFLOWS.md#starting-a-worker) shows how to stop it cleanly, and [how to run it as a service](docs/WORKFLOWS.md#run-it-as-a-service).

A *worker queue* says how much of one kind of work the worker may do at once, and what it uses up: the GPU, the processor and memory, or a provider's rate limit. Each number is a ceiling. Within it the worker [fills the machine](docs/SETTINGS.md#how-a-worker-fills-the-machine), and does less when something is full.

[Several workers on one machine](docs/SETTINGS.md#several-workers-on-one-machine) share its GPU and memory, also when they work for different control planes. `pnpm factorify with-gpu -- <command>` gives [work of your own](docs/SETTINGS.md#your-own-work-on-the-gpu) its turn on the GPU.

On another machine, check out the same code and verticals, and set `FACTORIFY_CONTROL_PLANE_URL` and `FACTORIFY_WORKER_TOKEN`. If you have run two control planes so far, you can [make them one](docs/ARCHITECTURE.md#two-control-planes-into-one).

## How it fits together

```text
 CLI, MCP, web workbench ──▶ control plane (HTTP + SQLite) ◀── workers (claim, renew, finish)
                                   │
                    queues, runs, approvals, spend, bandits
```

- **Run:** one item going through a factory's workflow. Its journal holds every finished step.
- **Run queue:** where runs wait. It has its own concurrency limit and never stops by itself: after repeated identical failures you get an alert, and it runs one at a time until a run passes.
- **Worker queue:** how much of one kind of work a worker does at once, such as two GPU jobs.
- **Lease:** a worker's time-limited hold on a run. When the worker disappears, another one carries on.
- **Bandit:** sends more runs to the arms that do better.

## What works today

| Area | State |
| --- | --- |
| Typed workflows: steps, parallel steps, [`sleep` and `waitForSignal`](docs/WORKFLOWS.md#waiting) for minutes or months, child runs, versions | Working, with [written rules](docs/tx/design/typed-workflow-invariants.md) |
| Queues, leases, retries, dead-lettering, cancel, schedules, signed webhooks, CSV import | Working |
| Agents: Claude Code, Codex, pi and others, with the model, settings and tools chosen per step | Working, through each agent's own login |
| Agents that T3 Code runs | New, and tried with T3 Code 0.1.16. It reports no tokens or cost, and takes no tools |
| Images, video and sound | ElevenLabs only so far. Other providers need [an adapter](docs/WORKFLOWS.md#images-video-and-sound) |
| Judges, rework and human review | Working. [When a run waits for you](docs/WORKFLOWS.md#asking-a-person) is your choice for each factory: always, below a score, or never. A score is optional, and [can be recorded after the run](docs/WORKFLOWS.md#rewarding-what-happened-afterwards) |
| [Review pages of your own](docs/WORKFLOWS.md#a-review-page-of-your-own), one per factory or per review, written with Effect UI | Working. What people say on any of them is kept in one list |
| [Blind comparison](docs/WORKFLOWS.md#two-results-side-by-side) of two results, with a count of which settings were preferred | New |
| [A supervisor](docs/WORKFLOWS.md#a-supervisor) for a factory: an agent that stops it, mends its code, proves the fix and starts it again | New, and tried with Claude Code. A fix is used by the worker that made it, without a restart |
| Spend limits | A daily cap per queue. An overall daily cap, a cap per run and a list of allowed providers apply once `[spend] enforced = true`. Each paid call is checked first. A run that meets a daily cap waits until midnight UTC and goes on with its finished steps, and one that reaches its own cap fails. What an agent's turn will cost is not known before it runs, so a turn can pass a cap. On a key, only Claude Code, Pi and services that send a `cost`, such as OpenRouter, name a price. Codex, Antigravity, Cursor, Kiro and OpenAI do not. While a cap is on, a run's next question to one of them is refused, and the run fails |
| Worker queues that follow the machine's load, with one GPU limit for all its workers | macOS and Linux. An Intel GPU on Linux cannot be read, so its tasks run one after the other |
| Benchmarks | Estimates from past results. No arm is run again |

## Switched off until you want it

These change how your work is run, spend money or remove local files, so each waits for you to turn it on. The first four are in `~/.config/factorify/config.toml`:

```toml
[adaptive_queues]
enabled = true                 # each queue finds how many runs at once it can take

[provider_pacing]
enabled = true                 # runs are spread over your agents so that their weekly limits last

[gepa]
enabled = true                 # an agent proposes better instructions from runs that went wrong

[storage]
move_local_files_to_r2 = true  # finished files of old runs move to Cloudflare R2
```

The rest are part of your factory:

```typescript
judge("eval", { agent: Critic, prompt, by: "criterion" }); // in the workflow: a score for each criterion of the rubric

defineFactory({
  // ...
  reward: { scoreWeight: 1, metrics: [{ metric: "signups", weight: 2, fullMarkAt: 50 }] }, // what a run earns its arm
  improve: { agents: ["writer"] }, // whose instructions GEPA may work on
});
```

Pacing has a switch on the Bandits page too. A proposal from GEPA is only a candidate: no run uses it until you activate it. A local file is deleted only after R2 has given back the same bytes. [Settings](docs/SETTINGS.md#run-queues-that-find-their-own-limit) and [Writing workflows](docs/WORKFLOWS.md#by-criterion) explain each one.

## Security

- The control plane listens on `127.0.0.1`, where anyone using the machine is an operator.
- To reach it from elsewhere, set `FACTORIFY_OPERATOR_TOKEN` and `FACTORIFY_WORKER_TOKEN` to two different long random values. It refuses to start on another address without them. `pnpm factorify:local` always listens on `127.0.0.1`. For another address, set `FACTORIFY_BIND_HOST` and both tokens in your shell and run `pnpm factorify install control-plane`, which keeps it running with launchd or systemd.
- **Guard the operator token like a root password:** an operator chooses programs that workers run. Use a private network such as Tailscale, or HTTPS, because tokens are not encrypted over plain HTTP.

[Settings and access](docs/SETTINGS.md) lists the environment variables, and explains separate tokens for people and scripts, and keeping files in Cloudflare R2.

## Working on Factorify

```sh
pnpm dev         # the control plane and the workbench, following your changes
pnpm check       # types, lint, tests and builds, as CI runs them
pnpm docs:sync   # regenerate the API reference and the pages of the written rules
```

[Architecture](docs/ARCHITECTURE.md) · [Effect conventions](docs/EFFECT.md) · [Control plane API](docs/WORKER-API.md) · [Events](docs/INSTRUMENTATION.md) · [Rules for coding agents](AGENTS.md)

## Licence

[MIT](LICENSE).
