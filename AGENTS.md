# Factorify

A self-hosted factory for staged, reviewed work: a control plane, workers and a workbench, on Effect 4.2.1. [README.md](README.md) says what it does and how to run it. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) says where things go, and [docs/EFFECT.md](docs/EFFECT.md) how the code is written.

## Keep it general

- Everything tracked works for any kind of work, not one customer or one kind of output. `packages/domains/factories/src/purity.test.ts` checks for private names, addresses and binary files.
- Real factories, rubrics, prompts and arms live in git-ignored `verticals/<name>/` and `factorify.local.config.ts`. `verticals/example/` is the tracked example.
- Machine names, addresses, account ids and secrets never go in tracked files. Templates hold `op://` references only.

## Layers

`packages/domains/*` → `packages/application` → `apps/*`, one way only (`agent-kit/import-boundaries`).

- **Domains** own their tables, rules and queries. Another domain imports a domain's root, `/schema` or `/api`; `/api` holds only what is safe in a browser. Tests may also use `/testing`.
- **The application layer** holds one use case per operation. The HTTP routes, MCP tools, `factorify cp` commands and API reference are all derived from its catalog, so add a use case, not a route.
- **Apps** are thin: transport, process start-up and platform calls. They never import a domain.
- Prefer fewer layers. No ports, repositories or services for a single use case.

## Rules

- **Database access is Drizzle, in the owning domain.** No SQLite driver, hand-written SQL or hand-decoded rows elsewhere (`agent-kit/no-raw-sql`).
- **No `any`, `as` (except `as const`), `!` or `unknown`**, in tests too. Prove a type with a schema decode, a narrowing check or a type guard.
- **Expected failures are typed Effect failures.** No `throw`, `async` functions or `new Promise` in domains or the application layer, and Effects run only in apps and tests.
- The lists of exempt files in `.oxlintrc.json` may only shrink.
- **Workflow settings are part of the run.** Follow [durable-run-config](.agents/skills/durable-run-config/SKILL.md) when a stage gains a setting that isn't secret.
- **Never set or read `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`.** Agent stages use each CLI's own login.
- Before adding a helper, look for one. Keep modules under 800 lines of code (`agent-kit/max-file-lines`).
- No em dashes in code, docs or interface text.

## Invariants

How runs, leases, retries, signals and stages must behave is written down in [docs/tx](docs/tx/index.md), as `INV-*` entries in `docs/tx/design/*.yml`. A test that proves one carries `// @spec INV-...`. After changing them, run `tx invariant sync` and `tx spec discover`.

## Working here

- Write the failing test first. Tests sit beside the code as `*.test.ts` and use a real in-memory or temporary SQLite database, with fakes only for outside services.
- `pnpm check` runs everything CI runs: types, lint, tests and builds. While iterating, run `pnpm exec vitest run <file>`.
- `pnpm docs:sync` rewrites the API reference after a change to a schema, a use case or an event. `docs-sync.test.ts` fails when it is out of date.
- `CLAUDE.md` links to this file. Edit this one.

## Working in parallel

Use one git worktree per task. Each has its own ports, database, settings and finished files, so several can run at once.

```sh
pnpm worktree create feat/example   # from HEAD, in .worktrees/, installed and set up
pnpm worktree list                  # every checkout and its port
pnpm worktree remove feat/example   # refuses while it is running or has uncommitted work
```

- In a worktree another tool made, run `pnpm install --frozen-lockfile && pnpm worktree setup`.
- `pnpm factorify`, `factorify:local`, `factorify:worker` and the workbench's dev server read that checkout's ports from `.factorify/dev.env`. Variables already set in your shell win, so unset `FACTORIFY_URL` first.
- Private verticals are links to the main checkout: an edit to one shows up everywhere, and the code it imports by relative path is the main checkout's.
- Remove a worktree with the command above. Plain `git worktree remove` also deletes ignored files, without the checks.
