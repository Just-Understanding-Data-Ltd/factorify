# Factorify

A self-hosted factory for repeatable, reviewed work: a control plane, workers and a workbench, on Effect 4.2.1.

## Where to look

| When you | Read |
| --- | --- |
| want to know what it does, or run it | [README.md](README.md) |
| wonder where something goes, or how a run works | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| write or change code | [docs/EFFECT.md](docs/EFFECT.md) |
| write a workflow or a review page | [docs/WORKFLOWS.md](docs/WORKFLOWS.md) |
| add a setting, or change what a worker or an access token may do | [docs/SETTINGS.md](docs/SETTINGS.md) |
| call the control plane | [docs/WORKER-API.md](docs/WORKER-API.md) |
| send or read events | [docs/INSTRUMENTATION.md](docs/INSTRUMENTATION.md) |
| meet a lint error, or add a rule | [packages/tooling/lint/README.md](packages/tooling/lint/README.md) |
| change how runs, leases, retries or signals behave | [docs/tx/index.md](docs/tx/index.md) |

## Keep it general

- Everything tracked works for any kind of work, not one customer or one kind of output. `packages/domains/factories/src/purity.test.ts` checks for private names, addresses and binary files.
- Real factories, workflows, rubrics, prompts and arms live in git-ignored `verticals/<name>/`. `verticals/example/` is the tracked example.
- Machine names, addresses, account ids and secrets never go in tracked files. Templates hold `op://` references only.

## Layers

`packages/domains/*` → `packages/application` → `apps/*`, one way only (`factorify/import-boundaries`). `packages/sdk` stands apart: it builds only on Effect and on the contracts for media and agents (`media-core`, `provider-core`), and a vertical needs nothing else of ours. A new package beneath the domains gets its place in that rule.

- **Domains** own their tables, rules and queries. They are imported as `@domains/<name>`, so an import shows which one it is from. Another domain imports a domain's root, `/schema` or `/api`; `/api` holds only what is safe in a browser. Tests may also use `/testing`.
- **The application layer** holds one use case per operation. The HTTP routes, MCP tools, `factorify cp` commands and API reference are all derived from its catalog, so add a use case, not a route. Imports go from `features` to `workflows` to `platform`, and a feature never uses another (`factorify/feature-boundaries`).
- **Apps** are thin: transport, process start-up and platform calls. They never import a domain. In the workbench, imports go from `app` to `features` to `components` and `lib`, and a feature uses only the `queries.ts` of another (`factorify/feature-boundaries`).
- **The SDK** (`packages/sdk`) is what workflows are written with, beside `effect/workflow` itself, and the engine that runs them. Only it and the verticals import `effect/workflow`. Workers and the control plane share its `/protocol`.
- **The worker** (`packages/worker`) carries runs out: `createWorker`. It stands where an app does: it uses the application layer's `/control-plane/worker` entry and calls the control plane through its catalog, never a domain or the database. `factorify worker start` only loads the plugins and starts it. It connects out to the control plane, which alone starts runs: nothing calls a worker.
- **Agent providers** (`packages/providers/*`) each run one agent behind the contract in `provider-core`. Only the worker runs them, through `provider-registry`; everything else uses their names (`provider-registry/catalog`) and the shape of a model's settings (`provider-core/model`). [Adding one](docs/ARCHITECTURE.md#agent-providers) needs no change outside `packages/providers`.
- Prefer fewer layers. No ports, repositories or services for a single use case.

## Rules

- **Database access is Drizzle, in the owning domain.** No SQLite driver, hand-written SQL or hand-decoded rows elsewhere (`factorify/no-raw-sql`).
- **No `any`, `as` (except `as const`), `!` or `unknown`**, in tests too. Prove a type with a schema decode or a narrowing check.
- **Fix a type or lint error, never hide it.** These are errors as well: comments that disable a rule or a diagnostic, `JSON.parse` and `.json()` (decode the text with `Schema.fromJsonString`), written `x is T` guards (let TypeScript infer them, or use `Schema.is`), overloads, `declare`, `.d.ts` files, type parameters that only the answer mentions, and skipped tests. [docs/EFFECT.md](docs/EFFECT.md#no-way-round-the-type-checker) says what to write instead.
- **Expected failures are typed Effect failures.** No `throw`, `async` functions or `new Promise` in domains or the application layer, and Effects run only in apps and tests.
- The exceptions listed in `.oxlintrc.json` and `packages/tooling/lint/pinned.ts` may only shrink. Never add to them or loosen a setting yourself: say what is in the way, and a person decides.
- **Follow `effect/workflow` wherever it has what is needed**, and behave as it does: `Workflow`, `Activity`, `Activity.retry`, `DurableClock`, `DurableDeferred`, compensation, and in tests `WorkflowEngine.layerMemory` and `TestClock`. Make a primitive of our own only when it has none and there is no other way.
- **Workflows live in verticals**, as code: `verticals/<name>/`. Outside a step, a workflow only decides: no clock, no randomness, no side effects, because that code runs again on every replay. Changing one that has runs under way means a new version.
- **So do review pages**, in `verticals/<name>/review/`. They are [Effect UI components](docs/WORKFLOWS.md#a-review-page-of-your-own) for the browser, so they import nothing from Node.
- **Workflow settings are part of the run.** Follow [durable-run-config](.agents/skills/durable-run-config/SKILL.md) when a step gains a setting that isn't secret.
- **Never set or read `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`.** Agent steps use each CLI's own login.
- Before adding a helper, look for one. Keep modules under 800 lines of code (`factorify/max-file-lines`).
- Keep functions small, flat, and cohesive: `eslint/max-depth` (<= 4), `eslint/max-params` (<= 5), and `eslint/no-param-reassign` are strict errors across the repo, and `pnpm lint:project` enforces zero circular file imports plus a production code-quality ratchet (`maxFnLines <= 120`, `maxStatements <= 50`, `maxCyclomatic <= 15`, `maxCognitive <= 15`, `maxCallbackDepth <= 3`, `maxLets <= 4`, zero nested ternaries).
- Model multi-flag lifecycles as explicit discriminated-union state machines (e.g. `WorkerPhase`, `LeaseState`, `ConversationTarget`, `RunFlowSpan`) so illegal states are unrepresentable, parse untyped inputs once at the boundary, and keep CLI/HTTP/workflow entrypoints thin.
- No em dashes in code, docs or interface text.

## Invariants

How runs, leases, retries, signals and workflows must behave is written down in [docs/tx](docs/tx/index.md), as `INV-*` entries in `docs/tx/design/*.yml`. Each names a test, and that test carries `// @spec INV-...` on the line above it. `pnpm lint:project` fails when one of the two is missing. After changing a rule, run `pnpm docs:sync`, which writes the pages beside it.

## Working here

- Write the failing test first. Tests sit beside the code as `*.test.ts` and use a real in-memory or temporary SQLite database, with fakes only for outside services.
- A test that runs an Effect is `it.effect` of `@effect/vitest`, whose time stands still until `TestClock` moves it, or `it.live` where the work takes real time. The helpers of such a test give Effects too, so that it never calls `Effect.runPromise`. A test that drives a server, a page or a worker from outside stays an `async` function. `testFactory` is for what Effect has no idea of, such as agents and reviews.
- `pnpm check` runs everything CI runs: types, lint, tests and builds. While iterating, run `pnpm exec vitest run <file>`, or `pnpm test:quick` for every test that is not end to end.
- Move or rename in its own commit, with no change in behaviour.
- `pnpm docs:sync` rewrites the API reference and the pages of `docs/tx` after a change to a schema, a use case, an event or a rule. `docs-sync.test.ts` fails when it is out of date.
- `CLAUDE.md` links to this file. Edit this one.

The end of a test file's name says what kind it is:

| Name | What it does | Run them |
| --- | --- | --- |
| `*.test.ts` | Tests one module, or one server in the test's own process | `pnpm test:quick`, with the next ones |
| `*.play.test.ts` | Uses a page of the workbench as a person does, without a browser | `pnpm exec vitest run .play.test` |
| `*.e2e.test.ts` | Runs a control plane together with real workers, or starts the programs themselves. Slow | `pnpm exec vitest run --project e2e` |

## Working in parallel

Use one git worktree per task. Each has its own ports, database, settings and finished files, so several can run at once.

```sh
pnpm worktree create feat/example   # from HEAD, in .worktrees/, installed and set up
pnpm dev                            # in it: the control plane and the workbench, following your changes
pnpm worktree list                  # every checkout, its port and what runs there
pnpm worktree stop feat/example     # stop what runs there
pnpm worktree remove feat/example   # refuses while it is running or has uncommitted work
```

- In a worktree another tool made, run `pnpm install --frozen-lockfile && pnpm worktree setup`.
- `pnpm factorify`, `factorify:local` and the workbench's dev server read that checkout's ports from `.factorify/dev.env`. Variables already set in your shell win, so unset `FACTORIFY_URL` first.
- Private verticals are links to the main checkout: an edit to one shows up everywhere, and the code it imports by relative path is the main checkout's.
- Servers that nobody needs any more are stopped by `pnpm dev`, and once an hour by the tests: those of a worktree that is gone, those of a merged branch an hour after they started, and what a killed test run left. `pnpm worktree reap` does it now, and `FACTORIFY_KEEP_SERVERS=1` keeps them.
- Remove a worktree with the command above. Plain `git worktree remove` also deletes ignored files, without the checks.
