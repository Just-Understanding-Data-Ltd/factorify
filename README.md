# Factorify

Run repeatable work like a production line: queue it, hand it to workers on your own machines, review what comes back, and learn which way of doing it works best.

Factorify is a self-hosted control plane, a worker and a web workbench, written in TypeScript on [Effect](https://effect.website). It suits any job that has stages, costs money or time, and needs checking: agent coding tasks, research and reports, data processing, document handling, evaluations, or media production.

A *factory* describes the stages for one kind of work: ask an agent, run a command, check the result, wait for a person. Your own factories live in a private plugin, so your prompts, rules and scoring stay out of the core.

> **Status: early.** Queues, stages, agent turns, checks, rework and human review all run today. See [what works today](#what-works-today) for the gaps.

## Quick start

You need Node 24 and [pnpm](https://pnpm.io).

```sh
git clone https://github.com/Just-Understanding-Data-Ltd/factorify.git
cd factorify
pnpm install
pnpm --filter @factorify/workbench build
pnpm factorify:local
```

Open <http://127.0.0.1:4310>. The control plane keeps its data in `.factorify/local.db` and writes its settings to `~/.config/factorify/config.toml` the first time it starts.

In another terminal, queue a run for the example factory:

```sh
export FACTORIFY_URL=http://127.0.0.1:4310
pnpm factorify cp queues.push --queueId default \
  --json '{"factoryId":"example-editorial","items":[{"title":"Why rivers bend","payloadJson":"{}"}]}'
pnpm factorify runs list
```

The run waits in its queue until a worker claims it. The example asks Claude Code for the facts and a draft, has the draft checked, and waits for you to approve it.

### Start a worker

A worker connects out to the control plane, so it can sit on any machine that can reach it. On the same machine:

```sh
pnpm factorify:worker   # finished files go to .factorify/artifacts, where factorify:local keeps them
```

On another machine, set `FACTORIFY_CONTROL_PLANE_URL`. Finished files are then sent to the control plane, each up to `worker_upload_max_mb` (2048) in size. With a Cloudflare R2 bucket (`R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`) the worker puts them there itself.

For factories written as [typed workflows](packages/sdk), there is also a command that says what is missing before it starts:

```sh
FACTORIFY_WORKER_TOKEN=... pnpm factorify worker start --url http://<control plane>:4310
```

Or make the worker part of your own program:

```ts
import { NodeRuntime } from "@effect/platform-node";
import { createWorker } from "@tx-agent-kit/worker";
import { article } from "./article";

NodeRuntime.runMain(createWorker({ url: "http://127.0.0.1:4310", token: process.env.FACTORIFY_WORKER_TOKEN, workflows: [article] }).run());
```

A worker does several things at once, in *lanes*. `FACTORIFY_LANES="gpu:heavy=1,agent-bridge=4,render=3"` allows one heavy GPU job, four agents and three renders. Each number is a ceiling: the worker lowers a lane when memory, the processor or a provider's rate limit is full, and raises it again when there is room.

Set `ELEVENLABS_API_KEY` to allow paid narration. Set the same `FACTORIFY_WORKER_TOKEN` on the control plane and its workers to require it on worker calls.

## How it fits together

```text
 CLI, MCP, web workbench ──▶ control plane (HTTP + SQLite) ◀── workers (claim, renew, complete)
                                   │
                    queues, runs, approvals, spend, bandits
```

- **Factory:** the stages, output type, scoring rubric and approval mode for one kind of work.
- **Run:** one item going through a factory. Its status changes go through a single state machine, and each one is logged.
- **Queue:** where runs wait. It has its own concurrency limit and pauses itself after repeated identical failures.
- **Worker:** claims a run under a lease, and reports its result, cost and files.
- **Arm:** one variant of a factory's settings. A multi-armed bandit shifts runs towards the arms that do better.

Code depends in one direction: `packages/domains` → `packages/application` → `apps/*`. Every operation is one use case in the application layer, and the HTTP routes, the MCP tools and `factorify cp` are all derived from the same catalog.

## What works today

| Area | State |
| --- | --- |
| Queues, leases, retries with backoff, dead-lettering | Working |
| Cancel, terminate, signals, child runs, opt-in run timeouts | Working, modelled on Temporal and covered by [written invariants](docs/tx/index.md) |
| Schedules, signed webhooks, CSV import | Working |
| Workbench, CLI and MCP server | Working |
| Agent turns in a run, through Claude Code, Codex, pi and other CLIs | Working, using each CLI's own login |
| Spend limits | A daily cap per queue (`spend_cap_millicents`). An overall daily cap, a per-run cap and an allowed-provider list apply once `[spend] enforced = true`. Agent turns are not metered before they run |
| Running a factory's stages | Working, for stages that say what does their work: an agent's prompt or a command. A factory without any gets a placeholder file |
| Checks that score the work, and send it back with their notes | Working. The bandit still gives every unscored success the same value |
| Pausing for a person, who can approve, reject or send back | Working |
| Worker lanes that follow the host's load | Working on macOS and Linux; the GPU's load is read on macOS only |
| Benchmarks | Estimates from each arm's past results. No arm is actually re-run |

## Security

Read this before you expose it to a network.

- The control plane listens on `127.0.0.1` by default, where anyone using the machine is an operator.
- To reach it from elsewhere, set `FACTORIFY_OPERATOR_TOKEN` and `FACTORIFY_WORKER_TOKEN`, two different long random values. It refuses to start on another address, or with `FACTORIFY_ALLOWED_HOSTS`, without them. Your browser then asks you to sign in: any user name, with the operator token as the password.
- Give each person, script or worker its own token instead of sharing those two: `pnpm factorify cp serviceAccounts.create --name ci --role operator` (or `--role worker`). The token is shown once, and `serviceAccounts.revoke` stops it at once.
- **Guard the operator token like a root password:** an operator chooses programs that workers run. Neither token is encrypted over plain HTTP, so use a private network such as a Tailscale tailnet, or HTTPS.
- Provider keys saved in the workbench are encrypted at rest. Don't put secrets in `config.toml`.

## Make your own factory

Copy [`verticals/example`](verticals/example/index.ts) to `verticals/<your-name>/`, then change its factories, rubrics and arms. A stage names what does its work:

```ts
{ id: "draft", kind: "generate", run: { agent: { prompt: "Write about {{title}}, using {{stages.research}}" } } }
{ id: "check", kind: "eval", rework: { to: "draft", times: 2 }, run: { command: ["./check.sh"] } }
{ id: "human-review", kind: "human-review", rewindTo: "draft" }
{ id: "film", kind: "render", capabilities: ["gpu:heavy"], run: { command: ["./film.sh"], artifact: "film.mp4" } }
```

A command reads the run so far as JSON on stdin, works in a folder that all of the run's stages share, and prints its result. Exit code 75 means "try again later". An `eval` stage answers with JSON holding a `score` from 0 to 100. [How stages run](docs/tx/design/stage-execution-invariants.md) has the exact rules.

Everything in `verticals/` except the example is git-ignored, so private prompts and settings stay out of the repository. See [verticals](verticals/README.md).

## Settings

[`config.toml.example`](config.toml.example) lists every setting. The environment variables you are most likely to need:

| Variable | Used by | What it does |
| --- | --- | --- |
| `FACTORIFY_BIND_HOST`, `FACTORIFY_PORT` | control plane | Where it listens. Default `127.0.0.1:4310` |
| `FACTORIFY_ALLOWED_HOSTS` | control plane | Extra host names it answers to, separated by commas |
| `FACTORIFY_SQLITE_PATH`, `FACTORIFY_CONFIG_PATH` | control plane | Where the database and settings live |
| `FACTORIFY_OPERATOR_TOKEN` | control plane and the CLI | Asked of operators and the workbench. Required beyond `127.0.0.1` |
| `FACTORIFY_WORKER_TOKEN` | both, and the CLI | Shared token for worker calls |
| `FACTORIFY_URL` | CLI | The control plane to talk to |
| `FACTORIFY_ARTIFACTS_ROOT` | both | Where finished files go without R2: one folder for the control plane and its workers. The control plane's default is `artifacts` beside its database |
| `FACTORIFY_VERTICALS_DIR` | control plane | Where your factories live. Default `verticals` |
| `FACTORIFY_LANES` | worker | How much of each kind of work it does at once |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | both | Finished files and database backups |
| `RESEND_API_KEY` | control plane | Emails alerts, once both `[alerts]` addresses are set |

## Working on Factorify

```sh
pnpm check       # types, lint, tests and builds, as CI runs them
pnpm docs:sync   # regenerate the API reference
```

- [Worker and control plane API](docs/WORKER-API.md), also served at `/v1/docs`
- [Events and instrumentation](docs/INSTRUMENTATION.md)
- [Architecture](docs/ARCHITECTURE.md) and [Effect conventions](docs/EFFECT.md)
- [AGENTS.md](AGENTS.md), the rules for coding agents working here

## Licence

[MIT](LICENSE).
