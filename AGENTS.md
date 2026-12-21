# Factorify

We are building the primitives for a generalisable factory on Effect 4.2.1. The first dogfood will be on the content generation use cases.

## Factory Mission & Vertical Boundary

- **Generalisable factory primitives first:** Queues, TCP AIMD adaptive backpressure, lease-fenced outbound workers, durable `effect/workflow` checkpoints (`needs_human_approve` / `auto_approve`), two-level outer-loop Thompson Sampling + inner-loop GEPA/MIPROv2 optimization, user-defined metric funnels (with reusable example templates), 40-event standardized instrumentation (`FactoryEventEnvelope v1.0.0`), self-cleaning R2 artifact & SQLite WAL backup storage, and auto-synced OpenAPI/Worker docs (`pnpm docs:sync`).
- **Dogfood strictly via gitignored vertical plugins:** Keep all tracked code under `apps/`, `packages/`, `docs/`, and `verticals/example/` 100% generic and domain-agnostic (enforced by `packages/domains/factories/src/purity.test.ts`). Put real vertical configs, rubrics, prompts, and dogfood factories (starting with content generation) strictly in gitignored `verticals/<name>/` and `factorify.local.config.ts`.
- **Auto-synced docs & skills:** Run `pnpm docs:sync` after any control-plane schema, route, or instrumentation change (enforced byte-for-byte by `apps/control-plane/src/docs-sync.test.ts`). Follow `.agents/skills/durable-run-config/SKILL.md` so all durable workflow config variables are embedded in `runConfig` and imprinted via `runConfigSha256`.
- **Writing style:** No em dashes in code, docs, or UI copy.

## Database choice

<!-- database:decision:start -->
Database implementation: d1.
User decision: d1.
<!-- database:decision:end -->

- Read `database.config.json` before database work. The branch preset is not a user decision.
- If `decision` is null, ask the user: "Should this project use Postgres through Cloudflare Hyperdrive, or Cloudflare D1?" Do not infer consent from the preset. Wait for the answer before database-specific work.
- Run `pnpm scaffold:database postgres` or `pnpm scaffold:database d1` after the user answers. This updates the implementation and records their decision here. `CLAUDE.md` links to this same file.
- Once decided, state the selected database when planning database changes. Do not ask again unless the user wants to switch.
- The switch preserves data and migration histories. It does not copy existing data between engines. Use an explicit migration plan for populated projects.
- Postgres owns application data when selected. Durable Objects, rate limiters, queues, Workflows and other Cloudflare platform services may be used alongside it.

## Architecture and Effect 4.2.1 rules

- Read `docs/ARCHITECTURE.md` and `docs/EFFECT.md` before changing architecture.
- Before adding a helper, search existing exports and nearby code; use native JavaScript for generic work, put browser-safe runtime primitives in `@tx-agent-kit/runtime/{errors,json,url}` or `@tx-agent-kit/config`, keep domain rules in their owning package, and consolidate only functions with matching behaviour and errors.
- Domains live in `packages/domains/<name>`:
  - Package root exports public Effect services and domain types.
  - `/api` exports browser-safe Effect schemas, `defineListQuery` definitions, and HTTP error unions (never `schema`, `schema.internal`, services, DB drivers, or Node/Cloudflare builtins).
  - `/schema` exports public Drizzle tables for database tooling and `/api` derivation.
  - `/schema.internal` exports server-only internal Drizzle tables (secrets, claim tokens, webhooks, outbox, placement, reversals) that must never leak into `/api` or `apps/web`.
  - `/testing` exports `makeTableFactory` row builders and `testFactories` for every table owned by the domain.
- Import another domain's exported schema, `/api`, or service by package name. Never import its internals or cross workspace boundaries with relative paths.
- Domains own tables, contracts, typed errors and Effect services. Domain services may import public sibling services; the dependency graph must remain acyclic. `packages/application` composes services, coordinates cross-domain workflows, and exposes `EdgeApi` + `makeEdgeClient` + `deriveMcpTools` from `@tx-agent-kit/application/api`. Apps own transport and platform composition. Do not add ports, repositories or a Layer per use case without a concrete need.
- Dependencies flow `packages/domains/*` -> `packages/application` -> `apps/*`: app source reaches domains only through `@tx-agent-kit/application` and its public subpaths, never a domain package; app tests may still use a domain's `/testing` builders (`agent-kit/import-boundaries`).
- Durable execution and task dispatch invariants (Temporal-style: run state machine, fencing, signals, retries, schedules) are tx invariants in `docs/tx/design/*.yml`. A test that proves one carries `// @spec INV-...`; run `tx invariant sync` and `tx spec discover` from the repo root after changing them.
- Database access is Drizzle only, through the owning domain's tables and service: no SQLite driver, hand-written SQL or hand-decoded rows anywhere else (`agent-kit/no-raw-sql`; its `legacy` list in `.oxlintrc.json` may only shrink).
- Use Effect 4 `Context.Service` with deterministic keys (`@tx-agent-kit/<pkg>/<module>/<Service>`) and explicit `Layer.effect` / `Layer.scoped` / `Layer.succeed` construction. Keep each service and its open-dependency `Live` Layer together in `service.ts`; split substantial implementations when useful. Capture dependencies during construction rather than leaking them into method requirements. Pure rules remain ordinary functions.
- Assemble domain Layers in `packages/application`. Apps supply configuration, database bindings and resource lifecycles. Keep authenticated actor and tenant scope invocation-local (`inTenant`, `withTenantLayer`, `inControl`, `provideScoped`). Never bake production dependencies into test Layers or override dependencies after a dependent service has captured them.
- `unknown` is permitted only on reviewed incoming user/API input declarations that immediately validate or narrow it. No internal `unknown` values, return types, collection elements, type aliases, `Schema.Unknown` or double casts through `unknown`, including tests. Use concrete domain types, inferred operation results, `JsonValue` / `JsonObject` for genuinely dynamic JSON, and generic result-preserving helpers. Register new input decoders in `packages/tooling/lint/rules/validated-input.mjs` with a regression.
- No type assertions (`as T`, `<T>x`), non-null assertions (`!`) or explicit `any`, including tests: prove the type with a schema decode, a narrowing check or a type guard. `as const` is allowed. The legacy list in `.oxlintrc.json` (the override that turns `typescript/consistent-type-assertions` off) may only shrink; `type-assertions-legacy.test.ts` enforces it.
- Expected business and infrastructure errors use typed Effect failures (`Schema.TaggedError` / `Data.TaggedError`, yieldable directly with `yield* error` without wrapping in `Effect.fail`). No `throw` statements, explicit `any` or Promise orchestration in Effect core implementations. Vendor callbacks and app/process boundaries may translate failures to the vendor's required rejected Promise or exception. Run Effects at those boundaries, not inside other Effects.
- Drizzle (`drizzle-orm@1.0.0-rc.4`) is authoritative: derive Effect schemas with `drizzle-orm/effect-schema`, and use `drizzle-orm/node-postgres` or `drizzle-orm/d1` (do not import `drizzle-orm/effect-postgres` or `drizzle-orm/effect-d1`). `packages/db` aggregates table-only exports for migrations; never import services into the schema registry. Typed database clients are cached per D1 binding or scoped to the current Postgres invocation via `ControlDatabase` / `Database` Layers.
- Use `@tx-agent-kit/query` (`defineListQuery` in browser-safe domain `/api`, `defineTableListQuery` + `runListQuery` from `@tx-agent-kit/query/drizzle` in server domain services) for cursor-paginated, sorted, filtered list endpoints.
- Every registered table (including `schema.internal.ts` tables) requires a typed `@tx-agent-kit/testing` (`makeTableFactory`) builder and `testFactories` entry. Run `pnpm factories:sync` after schema changes. Keep testing imports out of production. CRUD operations declare complete resource metadata; custom operations remain explicit. Follow `docs/CRUD.md`.
- Metered native jobs allocate before paid work, preserve exact cost evidence, reserve approval increases before resuming, and hold ambiguous usage for audited reconciliation. Follow `docs/METERED-JOBS.md`.
- Use `pnpm scaffold:domain` for repetitive domain setup. Keep business rules handwritten and small.
- Keep files modular and anti-slop (`agent-kit/max-file-lines`): normal modules cap at `800` code lines and composition roots/tests cap at `2,000` code lines (excluding blank lines, comments, and `*.generated.*`). Keep code SOLID, DRY, and KISS and always de-duplicate shared logic instead of copy-pasting; if an area has no established folder structure for a new capability yet, launch 2-3 subagents to propose competing modular architectures and implement the most SOLID, DRY, KISS option.

## Web UI and frontend testing

- `apps/web` is pure `effect/ui` + `shadcn-effect` + Tailwind CSS + Vite + `@effect/ui-devtools` MCP. Zero React, zero Orval, zero MSW, zero Faker, zero `ra-core`. No Drizzle runtime or server/internal schema imports in `apps/web` (consume `@tx-agent-kit/application/api`, domain `/api`, and browser-safe runtime subpaths).
- Keep `shadcn-effect` primitives (`apps/web/src/components/ui`) and `@/*` aliases under `apps/web`. Keep colors and radii in semantic theme tokens, use Tailwind for layout, and follow [docs/SAAS-UI.md](docs/SAAS-UI.md) when designing or refining the SaaS workbench UI.
- Frontend tests (`pnpm test:frontend`) use `@effect/vitest`, `effect/ui/html/testing` (`HtmlPlay`, `HtmlScene`, `HtmlLocator`), `effect/ui/testing` (`Locator`, `Story`), and `makeWebTestEnv` in `apps/web/src/testing.ts` against happy-dom with deterministic typed service test Layers. Retain real API/database integration tests for permissions and persistence, plus a small browser journey suite (`pnpm test:browser`). Run `pnpm test:frontend` without a dev server or database.

## Agent debugging with Effect UI DevTools (MCP, WebMCP, OpenTUI)

- `apps/web` runs `DevToolsVite.plugin({ dispatch: true, port })` in dev (`apps/web/vite.config.ts`) and mounts `DevTools.layer({ position: "BottomRight", webMcp: { dispatch: true } })` in dev only (`apps/web/src/main.ts`, tree-shaken out of production builds).
- Agents can connect to the live DevTools MCP server (or browser WebMCP via `navigator.modelContext`) to read the Effect UI `MessageLog`, inspect live Component `Model` state, Commands, Subscriptions, and causal chains, and (when allowed) dispatch `Message`s directly into running components.
- Discover the worktree's live DevTools MCP URL with `pnpm --silent cli dev status --json` (read-only; reads `devtoolsMcpUrl`, default `http://127.0.0.1:4774/mcp`, port controlled by `EFFECT_UI_DEVTOOLS_PORT`).
- Terminal UI apps built with `@effect/ui-opentui` stream their logs into the exact same browser inspector and MCP server by providing `DevToolsHeadless.layer({ server })` from `@effect/ui-devtools/DevToolsHeadless` (or `terminalDevToolsLayer()` from `@tx-agent-kit/local-runtime/devtools`). When Vite is not running, start the standalone inspector server with `pnpm exec effect-ui-devtools`.

## Platform, workers, telemetry and quality gates

- Cloudflare Workflows, queue consumers and cron stay in `apps/worker`. Optional Temporal clients and the rendering/agent-runtime workers live in `apps/native`; the Temporal service is provisioned elsewhere.
- Resolve tenant placement from the directory. Every tenant query includes `tenantId`. Missing placement fails closed.
- D1 batches or Postgres serializable transactions for atomic writes. Credit ledger and usage records are immutable audit trails and never pruned.
- Arize Phoenix (`docker-compose.phoenix.yml`, `pnpm phoenix:up`) is optional and local-only (UI + OTLP HTTP at `http://127.0.0.1:6006`). Optional production telemetry goes through an own-hardware Collector to GCP. Follow `docs/OBSERVABILITY.md`; preserve W3C context across durable events and keep metrics bounded.
- TDD. Run focused tests while iterating; lint and type-check at the final gate.
- Root `tsconfig.json` enables `strict`, `exactOptionalPropertyTypes`, and `verbatimModuleSyntax`, plus pinned `@effect/language-service` Effect v4 correctness and anti-pattern diagnostics. `pnpm lint` runs `pnpm lint:oxlint` (`--deny-warnings`), `pnpm lint:project`, and `pnpm lint:effect`. Use workspace TypeScript in editors; keep v3-only diagnostics disabled; do not patch the shared TypeScript installation.
- Lint lives in `packages/tooling/lint`: source rules run through Oxlint, project checks cover table ownership, tenant columns, factory coverage, package cycles, hardcoded secrets, and internal table leaks. Add co-located regressions there, not new root boundary scripts.
- CLI (`apps/cli`) uses pure `effect/cli` + `@tx-agent-kit/local-runtime` + `effect/http` (`HttpClient`). It defaults to local direct application execution, isolates ignored state per Git worktree, uses real sessions, and requires explicit remote profiles.
- Tests are co-located: `*.test.ts` for focused rules/services, `*.integration.test.ts` for real services on isolated workerd and the selected database, `*.play.test.ts` / `*.story.test.ts` for Effect UI tests, and `*.build.test.ts` for fresh Wrangler bundles and service bindings. Shared harness utilities do not own product assertions. No root `tests/` directory.
- Prefer real local instances of the selected database for migrations, constraints, tenant isolation, concurrency and financial invariants. Substitute external providers for ordinary tests; separately verify provider serialization/error contracts and explicit live staging canaries. Apply migrations and isolate fixtures in disposable test storage, never persistent worktree data. Test/build runtimes dispose on completion and interruption; no `pnpm dev` or provider credentials required for ordinary tests.
- `pnpm dev` runs via `@tx-agent-kit/local-runtime`, shares worktree state with CLI, allocates ports and owns the runtime lock. Never tear down shared external infrastructure.
- Secret templates contain only `op://` references. No secrets or hardcoded personal account IDs in git.

## Execution setup

- Read `database.config.json`, `execution.config.json` and `observability.config.json` before platform work. If a required user choice is undecided, ask the user and wait for their answer. Presets are not decisions.
- Humans use `pnpm run setup` interactively. Agents use `pnpm --silent run setup --database postgres|d1 --temporal yes|no --observability console|local|gcp|off --non-interactive --json` after receiving the user's choice. `pnpm run setup help` lists connection flags.
- State the saved database and Temporal decisions when planning platform work. Do not ask again unless the user wants to switch.
- Run `pnpm run setup doctor` for the checklist. `--connect` performs read-only checks with injected secrets. Smoke jobs are explicit writes. Keep secrets out of CLI flags and pass them through `op run`.
- Native Postgres activities use shared public services with direct clients and fresh tenant placement scopes. Native D1 activities call authenticated API endpoints. Cloudflare owns credit reservation, settlement, notifications and waiting for results.

## Native execution choice

<!-- execution:decision:start -->
Temporal decision: disabled.
Worker types when enabled: rendering, agent-runtime. Temporal service is externally provisioned.
<!-- execution:decision:end -->

<!-- observability:decision:start -->
Observability decisions: {"local":{"mode":"local"}}. Ask the user before choosing any unset environment. GCP collector on own hardware is the staging/prod default; off must be explicit.
<!-- observability:decision:end -->

- Operation exposure and grants follow [docs/OPERATION-POLICY.md](docs/OPERATION-POLICY.md). Agent command references are generated in [docs/generated/agent-operations.md](docs/generated/agent-operations.md) via `pnpm exec tsx scripts/generate-agent-instructions.ts` and checked with `pnpm agents:check`; use live discovery before calling. Do not edit generated agent references.
- Use `pnpm worktree:create` and `pnpm worktree list|setup|verify|stop|remove` for lifecycle management. Preserve diagnostics and remove only clean merged worktrees. `pnpm check --json --label NAME -- COMMAND` retains diagnostic artifacts. External HTTP tests can use `@tx-agent-kit/http-vcr` with explicit record/replay and an origin allowlist.

## Local worktree resources

- Follow [docs/WORKTREES.md](docs/WORKTREES.md). Local Postgres uses shared infrastructure with separate worktree schemas; Temporal uses the configured shared namespace and prefixed rendering/agent-runtime queues. KV/R2 share a local service with enforced worktree prefixes. D1 remains worktree-local.
- Read the saved database and Temporal choices before setup. Ask the user only when undecided; record their choices through setup. Humans and agents use the same setup implementation. Never infer project choices from local infrastructure defaults.
- Use the versioned ignored worktree manifest and shared connection resolver. Do not invent cache keys, ports, Temporal prefixes or direct Postgres URLs independently. Never copy state between checkouts.
- Worktree stop/remove must preserve shared infrastructure and other worktrees. Only explicit `pnpm infra:stop --yes` may stop repository-owned shared services after checking active runtimes and locks. Never manage the external Temporal service or shared external infrastructure.
- Run `pnpm test:hermetic` for changes to local resource ownership, setup, database scoping, native routing or teardown, alongside focused regressions and the usual lint/type checks.

## Factorify Content Factory Architecture

Factorify is a modality- and domain-agnostic content factory platform built on `tx-agent-kit-edge` (Effect 4.2.1). Overview: [README.md](README.md); invariants: [docs/tx/index.md](docs/tx/index.md).

- **Deployment topology:** One always-on machine runs the control plane, its SQLite WAL database and the workbench. Workers with GPUs, ffmpeg or agent CLIs run on any machine that can reach it, and connect outbound. Machine names, addresses and accounts belong in ignored local config, never in tracked files (`packages/domains/factories/src/purity.test.ts`).
- **Core domains (modality-agnostic first-class entities):** `factories` (code-first Effect DAGs with composable `human-review` nodes), `queues` (intake & resource queues with Effect TCP AIMD + latency-gradient adaptive backpressure across GPUs, centralised Remotion `render-host`, and agents), `hosts` (multi-host work-stealing pool + failover), `agents` (registered OAuth providers + standardized portable `AgentThread`s across all 4 protocols: `acp`, `claude-agent-rpc`, `codex-app-server`, `pi-rpc`), `factory-runs` (immutable `RunManifest` input provenance & artifacts), `spend` (AI & media spend ledger + hard caps + OAuth quota reserve floors), `rubrics` + `eval-results` (versioned per-run & retroactive evals), `annotations` (human output annotation + AI-vs-human judge calibration), and `bandit-arms` (Multi-Arm Bandit Thompson Sampling / UCB1 allocation).
- **Verticals (never hardcoded in core):** Domain-specific factories, rubrics and arms live in git-ignored `verticals/<name>/` plugins. `verticals/example/` is the tracked reference.
- **Swappable `StoragePort` & `AssetTransferPort`:** Effect ports supporting Tailscale LAN HTTP, Cloudflare R2, and `local-fs` as interchangeable Layers. Final artifacts, manifests, evals, annotations, and scheduled SQLite WAL snapshots back up to Cloudflare R2 with SHA-256 verification; intermediate files are evicted immediately after each run finishes.
- **UI (`apps/web`):** Pure `effect/ui` + `shadcn-effect` control plane adapting automatically to each factory `outputType` (`video/mp4`, `image/*`, `text/markdown`, `audio/*`, `web/bundle`) with live TCP `cwnd` gauges, live standardized `AgentThread` inspection, AI spend/quota bars, rubric evals, mobile-first annotation, and bandit leaderboards.
- **Spend & auth rules:** Never set or read `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`. Coding and critic agents run via registered OAuth protocol adapters (`acp`, `claude-agent-rpc`, `codex-app-server`, `pi-rpc`). All AI/media cash spend is gated by hard preflight `spend` caps; OAuth pools respect reserve floors before triggering AIMD failover.
- **Self-modifying optimization (DSPy-inspired GEPA & MIPROv2):** Reflective prompt evolution on rich `AgentThread`/rubric/annotation traces with Pareto-frontier arm retention, golden few-shot bootstrapping, meta-GEPA judge calibration, and candidate promotion gates under hard `spend` caps (never silently mutating live prompts).
- **Durable `RunConfig` Hash Imprinting (`.agents/skills/durable-run-config/SKILL.md`):** Embed all non-secret durable workflow config knobs inside the typed `runConfig` object and imprint its canonical `runConfigSha256` into `RunManifest` and `Activity` idempotency keys so the harness, Multi-Arm Bandits, and GEPA (reading code + traces) have exact provenance and deterministic replay.
