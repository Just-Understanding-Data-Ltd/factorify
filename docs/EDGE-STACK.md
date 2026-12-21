# The edge SaaS stack

Factorify grew out of a Cloudflare SaaS starter, tx-agent-kit-edge, and still contains it: `apps/api`, `apps/web`, `apps/worker`, `apps/mcp`, `apps/native` and the tenant-scoped domains. The factory itself (`apps/control-plane`, `apps/studio-worker`, `apps/workbench`) does not need any of it to run.

Choose Postgres through Hyperdrive or D1 with `pnpm scaffold:database`. Both database configurations include the switch. See [database setup](DATABASE.md) for local connections, provisioning and migrations. Agents ask until you record a choice.

After cloning, run `pnpm install` and `pnpm run setup`. The guided wizard works for humans; explicit flags and JSON output work for agents. Choose Postgres/Hyperdrive or D1, then optional native Temporal execution. See [setup](SETUP.md) and [Temporal workers](TEMPORAL.md).

A Cloudflare SaaS starter built on Effect 4.2.1 with Better Auth, `effect/http-api` (`EdgeApi` + `makeEdgeClient`), Drizzle-derived contracts (`drizzle-orm/effect-schema`), `@tx-agent-kit/query`, a pure `effect/ui` + `shadcn-effect` + Tailwind web app, `@effect/ui-devtools`, and a pure `effect/cli` + `@tx-agent-kit/local-runtime` CLI that runs locally without starting a server.

```sh
pnpm install --frozen-lockfile
pnpm cli org list
pnpm cli workspace create --name "Feature prototype"
pnpm cli credits balance
pnpm cli feedback create --title "Improve workspace switching" --description "Make switching easier"
pnpm cli jobs drain
```

Inside a checkout, the CLI imports `packages/application` directly and runs against the selected local database. It applies pending migrations and creates authenticated development fixtures automatically. State, credentials and selected context are isolated per Git worktree. D1 needs no database server; Postgres needs the configured local origin connections. No browser or live provider credentials are required.

```sh
pnpm worktree:create feature/prototype
# To open the web app when needed:
pnpm dev
```

`pnpm dev` (powered by `@tx-agent-kit/local-runtime`) shares that worktree's data, seeds owner/admin/member personas and chooses available ports. It prints the web, API and MCP endpoints, and enables `@effect/ui-devtools` on the Vite dev server for live DOM/signal inspection. CLI commands attach to the registered API while the server owns the data. Development login details live in ignored `state/<persona>-context.json` files, with mode 600. The default web port is 3310.

Read [CLI and worktrees](CLI.md), [architecture](ARCHITECTURE.md), [Effect composition and testing](EFFECT.md), and [deployment](DEPLOYMENT.md).

The [SaaS UI reference](SAAS-UI.md) describes the layout and interface direction.

## Generate, then customize

```sh
pnpm scaffold:domain notes --fields title:text,body:text
pnpm scaffold:domain tasks --scope workspace --fields title:text,completed:boolean
pnpm auth:schema
pnpm db:generate
pnpm factories:sync
pnpm exec tsx scripts/generate-agent-instructions.ts
```

The scaffold generates domain tables (`schema.ts`), browser-safe `/api` contracts and `@tx-agent-kit/query` definitions, Effect services (`service.ts`), `makeTableFactory` row builders (`testing.ts`), focused application registrations, `EdgeApi` HTTP endpoints, MCP tool definitions, and co-located database integration tests. Domains own business services; `packages/application` composes Layers and cross-domain workflows. Public services use root exports, browser-safe contracts use `/api`, database tooling uses `/schema` and `/schema.internal`, and test builders use `/testing`. Better Auth's CLI owns its auth and organization table definitions. [Effect composition and testing](EFFECT.md) gives concrete examples.

```sh
pnpm scaffold:project my-product my-product.example.com
```

This creates a clean sibling project with branding, Worker/resource names, staging/prod configurations and 1Password templates. It excludes git history, dependencies, databases and credentials. Provisioning and deployment remain explicit follow-up commands.

## Checks

```sh
pnpm test
pnpm test:frontend
pnpm test:integration
pnpm test:build
pnpm lint
# Run only the Effect 4 semantic diagnostics:
pnpm lint:effect
pnpm type-check
pnpm agents:check
pnpm deploy:dry-run
```

Frontend tests (`pnpm test:frontend`) run in happy-dom using `@effect/vitest`, `effect/ui/html/testing` (`HtmlPlay`, `HtmlScene`, `HtmlLocator`), `effect/ui/testing` (`Locator`, `Story`), and `makeWebTestEnv` with deterministic typed Effect service Layers and no server or database. Backend integration tests run in workerd with the selected real database and Workflows. Build tests use Wrangler's Node test harness against freshly bundled API/jobs/MCP Workers with isolated database storage. Tests live beside their source. The [lint setup](../packages/tooling/lint/README.md) combines Oxlint (`--deny-warnings`) source rules with project-wide ownership, tenant-column, factory parity, secret/internal-leak, and declared dependency checks, plus `@effect/language-service` v4 semantic diagnostics. `deploy:dry-run` builds the web app and bundles all three Workers without deploying.

Arize Phoenix is opt-in and local only: `pnpm phoenix:up`, UI + OTLP HTTP at `http://127.0.0.1:6006` (`OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:6006`). It runs as a single lightweight local container backed by SQLite.

For visual checks, start this worktree with `pnpm dev`, then run `pnpm test:browser` (uses Playwright / installed Chromium). The co-located browser tests exercise signup, onboarding, context switching, invitations, settings, and account persistence on desktop and mobile. Screenshots go to ignored `state/ui-verification`.

Template foundations: [typed factories and CRUD](CRUD.md), [metered native jobs](METERED-JOBS.md), and [Collector deployment and telemetry](OBSERVABILITY.md). Worktrees live under `.worktrees/` inside this repository.
