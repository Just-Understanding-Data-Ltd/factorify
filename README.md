# Factorify

Run repeatable work like a production line: queue it, hand it to workers on your own machines, review what comes back, and learn which way of doing it works best.

Factorify is a self-hosted control plane, a worker and a web workbench, written in TypeScript on [Effect](https://effect.website). It suits any job that takes several steps, costs money or time, and needs checking: agent coding tasks, research and reports, data processing, document handling, evaluations, or media production.

A *factory* does one kind of work with a *workflow*, a TypeScript function made of steps: ask an agent, run a command, check the result, wait for a person. Finished steps are remembered, so a run survives crashes and long waits. Your own factories live in a private plugin, so your prompts, rules and scoring stay out of the core.

> **Status: early.** Queues, workflows, agent turns, checks, rework and human review all run today. See [what works today](#what-works-today) for the gaps.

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

A worker is a process that connects out to the control plane and asks for work, so it can sit on any machine that can reach it. You start runs through the control plane, never by calling a worker. On the same machine:

```sh
pnpm factorify worker start
```

It carries out the workflows it finds in `verticals/`, the folder the control plane reads its factories from. On another machine, check out the same code and verticals, and set `FACTORIFY_CONTROL_PLANE_URL` and `FACTORIFY_WORKER_TOKEN`.

Finished files go through the control plane into its artifacts folder, each of up to `worker_upload_max_mb` (2048). To keep them in Cloudflare R2 instead, give both sides `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.

A worker does several things at once, in *lanes*. `FACTORIFY_LANES="gpu:heavy=1,agent-bridge=4,render=3"` allows one heavy GPU job, four agents and three renders. Each number is a ceiling: the worker lowers a lane when memory, the processor or a provider's rate limit is full, and raises it again when there is room.

To choose a worker's workflows and lanes in code, use [`createWorker`](docs/WORKFLOWS.md#starting-a-worker) from `@tx-agent-kit/worker`. Set the same `FACTORIFY_WORKER_TOKEN` on the control plane and its workers to require it on worker calls.

## How it fits together

```text
 CLI, MCP, web workbench ──▶ control plane (HTTP + SQLite) ◀── workers (claim, renew, complete)
                                   │
                    queues, runs, approvals, spend, bandits
```

- **Factory:** the workflow, output type, scoring rubric, approval mode and arms for one kind of work.
- **Run:** one item going through a factory's workflow. Every finished step is saved in its journal, and its status changes go through a single state machine.
- **Step:** a named piece of a workflow's work. It is done once, and its result is saved.
- **Queue:** where runs wait. It has its own concurrency limit and pauses itself after repeated identical failures.
- **Worker:** claims a run under a lease, calls its workflow, and reports each step's result, cost and files.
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
| Typed workflows: steps, parallel steps, waits, child runs, versions | Working, with [written rules](docs/tx/design/typed-workflow-invariants.md) |
| Checks that score the work, and send it back with their notes | Working. The bandit still gives every unscored success the same value |
| Pausing for a person, who can approve, reject or send back | Working |
| Worker lanes that follow the host's load | Working on macOS and Linux. The GPU's load is read from Apple, AMD and NVIDIA GPUs; with an Intel GPU on Linux it is unknown, and GPU lanes do not grow |
| Benchmarks | Estimates from each arm's past results. No arm is actually re-run |

## Security

Read this before you expose it to a network.

- The control plane listens on `127.0.0.1` by default, where anyone using the machine is an operator.
- To reach it from elsewhere, set `FACTORIFY_OPERATOR_TOKEN` and `FACTORIFY_WORKER_TOKEN`, two different long random values. It refuses to start on another address, or with `FACTORIFY_ALLOWED_HOSTS`, without them. Your browser then asks you to sign in: any user name, with the operator token as the password.
- Give each person, script or worker its own token instead of sharing those two: `pnpm factorify cp serviceAccounts.create --name ci --role operator` (or `--role worker`). The token is shown once, and `serviceAccounts.revoke` stops it at once.
- **Guard the operator token like a root password:** an operator chooses programs that workers run. Neither token is encrypted over plain HTTP, so use a private network such as a Tailscale tailnet, or HTTPS.
- Provider keys saved in the workbench are encrypted at rest. Don't put secrets in `config.toml`.

## Make your own factory

Copy [`verticals/example`](verticals/example/index.ts) to `verticals/<your-name>/`, give the plugin, its factories, workflows and arms new names, and change what they do. The work itself is a function:

```ts
const film = workflow("film", { version: 1, input: Schema.Struct({ topic: Schema.String }) }, ({ topic }) =>
  Effect.gen(function* () {
    const script = yield* agent("script", { prompt: `Write a one-minute script about ${topic}.` });
    yield* humanReview("approve", { rewindTo: "script", show: script.value });
    return yield* step("film", { needs: ["gpu:heavy"], success: ArtifactSchema }, command(["./film.sh"], { stdin: script.value }).pipe(Effect.andThen(publishFile("film.mp4"))));
  }),
);
```

[Writing workflows](docs/WORKFLOWS.md) explains it from the start, including how to test one without a server.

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
| `FACTORIFY_CONTROL_PLANE_URL` | worker | The control plane to work for. Default `http://127.0.0.1:4310` |
| `FACTORIFY_ARTIFACTS_ROOT` | both | Where finished files go without R2. The control plane's default is `artifacts` beside its database. Set it on a worker only when both share that folder |
| `FACTORIFY_VERTICALS_DIR` | both | Where your factories live. Default `verticals` |
| `FACTORIFY_LANES` | worker | How much of each kind of work it does at once |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | both | Finished files and database backups |
| `RESEND_API_KEY` | control plane | Emails alerts, once both `[alerts]` addresses are set |

## Working on Factorify

```sh
pnpm check       # types, lint, tests and builds, as CI runs them
pnpm docs:sync   # regenerate the API reference
```

- [Writing workflows](docs/WORKFLOWS.md)
- [Worker and control plane API](docs/WORKER-API.md), also served at `/v1/docs`
- [Events and instrumentation](docs/INSTRUMENTATION.md)
- [Architecture](docs/ARCHITECTURE.md) and [Effect conventions](docs/EFFECT.md)
- [AGENTS.md](AGENTS.md), the rules for coding agents working here

## Licence

[MIT](LICENSE).
