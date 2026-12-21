# Architecture

Choose the database with `pnpm scaffold:database`. See [database setup](DATABASE.md). The shared domain schemas instantiate the selected native Drizzle dialect. Postgres uses Hyperdrive in deployed Workers and explicit local origin connections; D1 uses Worker bindings. Both retain directory placement and explicit tenant predicates.

Import direction is `apps/*` -> `packages/application` -> `packages/domains` -> `packages/runtime`: apps import application programs, which compose domain services. Public sibling services may depend on each other when their dependency graph is acyclic. Dependencies point inward. Domain tables are the source for contracts; the `EdgeApi` definition and operation catalog are the source for transport surfaces.

```text
packages/domains/<name>  schema.ts, schema.internal.ts, browser-safe api.ts, Effect service.ts + Live Layer, testing.ts
packages/application     Layer composition, cross-domain workflows, typed operations, EdgeApi + makeEdgeClient (/api)
packages/query           Drizzle-enforced defineTableListQuery (browser-safe root) + runListQuery (/drizzle)
packages/config          Shared project metadata, public page metadata, and canonical URLs
packages/db              Table-only control/tenant registries and migrations (no owned tables or services)
packages/runtime         Typed database clients/context, common errors (/errors, /json, /url), telemetry, storage wire
packages/local-runtime   Effect-native local dev runtime, worktree state, infra supervisor, seeding, doctor
packages/testing         Drizzle-derived makeTableFactory row builders and isolated Postgres schema harness
packages/tooling/lint    Oxlint custom rules, project invariant checker, and pnpm factories:sync
packages/tooling/http-vcr Explicit record/replay HTTP fixture harness with origin allowlist
apps/api                 Effect HttpApi transport (EdgeApi handlers), auth/static/webhook entry points
apps/worker              Durable Cloudflare Workflow classes, queue and cron entry points
apps/native              Optional rendering/agent-runtime Temporal workers and native dispatcher
apps/cli                 Pure effect/cli command tree, local application runner, Effect HttpClient remote transport
apps/mcp                 MCP SDK transport derived from EdgeApi, authenticated API service binding
apps/web                 Pure effect/ui + shadcn-effect + Tailwind + Vite + @effect/ui-devtools
```

Domains expose five clean boundaries:
- Package root (`.`): public Effect services and domain types.
- `/api`: browser-safe Effect schemas, `defineTableListQuery` definitions, and HTTP errors. Never imports `schema.internal`, services, DB drivers, or Node/Cloudflare builtins.
- `/schema`: public Drizzle table definitions used by `/api` schema derivation and database tooling.
- `/schema.internal`: server-only internal Drizzle tables (auth sessions/verifications/API keys, tenancy placements, webhook receipts, outbox events/deliveries, credit reversals/budget fundings/metered actions, email enrollments) that must never enter browser bundles.
- `/testing`: `makeTableFactory` row builders and `testFactories` map, blocked from production code by lint.

Services capture typed database/provider dependencies during construction in `make` and expose Effect methods with typed failures (`DomainError`). `service.ts` owns the service and its open-dependency `Live` Layer; substantial capabilities use a companion file such as `campaigns.ts`, `metering.ts`, or `payments.ts`. Pure rules remain ordinary functions. Application composition supplies infrastructure before dependent services are constructed, then creates fresh invocation-local actor/tenant scopes (`inTenant`, `withTenantLayer`, `inControl`, `provideScoped`). Apps run Effects only at HTTP, Worker, CLI or vendor callback boundaries.

`packages/application/src/operations.ts` is a catalog of focused registrations. `op()` checks handler input/output types and validates dynamic transport inputs/results. `packages/application/src/api.ts` (exported as `@tx-agent-kit/application/api`) declares the browser-safe `EdgeApi` (`effect/http-api`), `makeEdgeClient` typed client, and `deriveMcpTools` metadata. Better Auth remains the vendor auth implementation; `AuthService` authenticates application calls, while `AuthGuards` composes cross-domain deletion/member rules. Drizzle wrappers are cached per D1 binding or scoped to a Postgres invocation and supplied through typed `ControlDatabase` / `Database` Context services. Database registries import only `/schema` and `/schema.internal` exports.

The Oxlint setup in `.oxlintrc.json` and `packages/tooling/lint` rejects server imports in the browser, `schema.internal` leaks into `/api` or `apps/web`, private/relative domain imports, workspace escapes, raw DB queries outside domains, invalid table ownership, `throw` statements, async orchestration, direct Effect execution, raw `node:fs`/`child_process` outside platform boundaries, and explicit `any` in Effect core. `unknown` is restricted to reviewed, validated user/API input declarations; internal types and tests use concrete contracts. The project checker (`pnpm lint:project`) verifies declared table ownership, non-null `tenantId` columns, 100% test factory parity, acyclic workspace dependencies, zero hardcoded secrets, and zero internal table leaks. See [lint tooling](../packages/tooling/lint/README.md) and [Effect composition and testing](EFFECT.md).

The domain scaffold (`pnpm scaffold:domain`) derives Effect schemas through `drizzle-orm/effect-schema`, adds a domain-owned Effect service, `/api` contracts and `@tx-agent-kit/query` definitions, `makeTableFactory` builders, focused application registrations with organization or workspace scope, `EdgeApi` endpoints, MCP metadata, and co-located integration tests. Better Auth's CLI owns auth and organization table definitions (`pnpm auth:schema`). There are no hand-maintained duplicate row contracts.

## Authentication and permissions

Better Auth owns email/password, automatic signup sessions, password recovery, account sessions, organizations, teams, invitations, scoped API keys, device authorization and OAuth/PKCE. New passwords use its hasher; legacy PBKDF2 hashes remain readable. Email verification is not a signup gate. Google is optional configuration.

Every non-public operation authenticates a current session/key/token inside `packages/application`. A caller-supplied user id never establishes identity. Organization membership, current admin/owner permissions, credential scope and workspace assignment are enforced before business queries. Scoped keys name allowed operation IDs, are tied to one organization, and cannot manage keys. OAuth validates active tokens, audiences and read/write scopes. Better Auth organization calls receive a short-lived delegated session only after the original credential passes these checks; it is revoked immediately afterward.

Owner transfer promotes the new owner before demoting the old owner in one atomic database batch. Hooks and SQL triggers protect owners and the last administrator. Organization deletion checks current ownership and subscriptions and deletes the parent first so SQLite cascades remain compatible with those member guards. API clients cannot bypass management rules through the vendor organization/key endpoints.

## Data placement

The control database owns auth, organizations/workspaces/membership, tenant placement, billing receipts/subscriptions/recharge settings and global product feedback. Tenant database shards own credits, private features, audit/notifications, outbox/email/campaigns, native jobs and optional automations.

```mermaid
flowchart LR
  CLI[Local CLI] --> App[Shared application]
  Web[Web / remote CLI / MCP] --> API[HTTP API]
  API --> App
  Jobs[Worker jobs] --> App
  App --> Control[Control database: membership + placement]
  Control --> Shard[Tenant database shard]
```

Placement is persisted, not recomputed by modulo hashing. Adding a shard does not move existing tenants. Unknown, moving, disabled and unbound placements fail closed. Tenant queries include explicit `tenantId` predicates for both providers; this starter does not rely on RLS. Workspace queries also restrict organization and assigned workspace. Global product feedback deliberately lives outside tenant data: anyone can read, signed-in users can create/vote/comment, and configured product administrators can moderate. Private organization features remain separate.

Moving a tenant requires a maintenance window, job drain, row/financial reconciliation and binding migration before activation. Automated relocation is not implemented. Deleted organizations do not erase financial audit history.

## Credits and billing

Credits are safe integer units. Reserve/settle/release and idempotent grants run in atomic batches (D1 batches or serializable Postgres transactions). Native database triggers enforce nonnegative balances, frozen accounts, monthly caps and immutable ledger/usage. Changed arguments for a reused reference fail; concurrent finalization only succeeds once. Financial records are never pruned.

Stripe checkout/portal use configured prices and a capability response disables unavailable actions. Signed webhook receipts are deduplicated; subscription state is timestamp-monotonic. Paid credit grants use payment-intent references. Partial refunds reverse cumulative entitlement once, preserve financial history and freeze accounts when spent credits create refund debt. Dispute terminal states survive late events.

Recharge has configured packs, saved payment methods, a monthly limit, atomic claims, Stripe idempotency keys, pending-intent reconciliation and 3DS browser confirmation. Failed or ambiguous charges remain paused for operator reconciliation. There is no generic billing retry/reset action that blindly clears an uncertain payment. Local payment effects require explicit opt-in. Automated tests use synthetic Stripe events against real local databases; live checkout/refund/dispute/3DS still need staging provider validation.

## Durable jobs and email

Workflow classes stay in `apps/worker`; their business helpers live in the application package. Queue dispatch verifies stored events and canonical placement, creates a deterministic instance and verifies an existing instance before treating an error as a duplicate. A cron sweep recovers unpublished outbox work. Workflow steps own idempotent notification/email writes.

Bounded maintenance releases expired holds, advances due campaigns, drains emails and prunes only transient published events/completed sends. Local CLI job draining runs these real Workflow classes without a server and preserves incomplete events for retry. Email uses Resend only when configured; default local sends become previews. Provider sends older than the idempotency window remain held for reconciliation. Unsubscribe preferences suppress campaign/event email.

Campaign and automation modules are off by default. Matching event campaigns enroll recipients idempotently, also supporting explicit enrollment/cancellation. Automation is a bounded notification schedule with pause and run history. The optional admin module exposes organization inspection, not a general database console.

## Web and local composition

`apps/web` is built directly with `effect/ui`, `effect/ui/html`, `effect/ui/kit`, `shadcn-effect` primitives (`apps/web/src/components/ui`), and Tailwind CSS. There is no React, Orval, MSW, or `ra-core` dependency. The `@/*` alias lives under `apps/web`. The full-height sidebar puts organization switching in the header and keeps one searchable workspace picker visible. Workspace management, Billing, Notifications, API keys, CLI/MCP and Account live in Settings; usage lives under Billing. Feedback sits in the navigation footer. `/account` redirects into an accessible organization's Settings, with a standalone fallback when no organization exists.

`apps/web` communicates with `apps/api` through `EdgeClient` (backed by `makeEdgeClient` from `@tx-agent-kit/application/api`) and `AuthClient` (Better Auth client), wrapped in reactive Effect UI queries and commands under `apps/web/src/queries/`. Loading states use `Skeleton` primitives, errors surface through `Alert` and `Sonner` toast notifications, and destructive actions require `AlertDialog` confirmation. During local development (`pnpm dev`), Vite mounts `@effect/ui-devtools` for live UI inspection over MCP.

Public routes carry canonical, Open Graph, Twitter and JSON-LD metadata; private app responses carry `noindex` headers. Blog content and legal copy are starter examples, not a migrated CMS or approved legal policy.

Local resource ownership follows [worktree isolation](WORKTREES.md): Postgres, KV and R2 share repository-owned services while schemas and prefixes isolate worktrees; Temporal shares an externally managed namespace with scoped execution identities. Worktree state is ignored and exclusive runtime access is serialized. `@tx-agent-kit/local-runtime` coordinates `pnpm dev`, `pnpm infra:ensure`, `pnpm dev:seed`, and `apps/cli`. CLI defaults to importing the application directly against the selected local database; an active development runtime switches it to its registered HTTP endpoint via `effect/http` (`HttpClient`). Normal and interrupted invocation cleanup disposes owned runtimes.

## Exclusions and versions

No agent chat, social/media domain, Temporal server, Redis, mobile app or Sentry is carried over. Optional production telemetry uses the independently deployed Collector described in [OBSERVABILITY.md](OBSERVABILITY.md). Arize Phoenix is local opt-in (`docker-compose.phoenix.yml`) and receives standard OTLP traces over loopback. Effect is pinned to 4.2.1 (`effect`, `@effect/platform-node`, `@effect/vitest`, `@effect/ui-devtools`, `@effect/language-service`). Drizzle ORM and Kit are pinned together to `1.0.0-rc.4` for Effect 4 schema support (`drizzle-orm/effect-schema`, `drizzle-orm/node-postgres`, and `drizzle-orm/d1`). HTTP API imports use `effect/http-api`; CLI uses `effect/cli`; web UI uses `effect/ui`. Better Auth dependencies share the pinned `@better-auth/utils` version so plugin context types agree. Upgrade these vendor groups together with generated-schema and native-runtime verification.

Email delivery configuration is available through the administrator-only `email status` operation. Members display preview, unconfigured or enabled status, and pending invitations have copyable acceptance links. Invitation status describes acceptance, not provider delivery. Creating an invitation reports that it was created; it does not claim an email was delivered.

## Optional native workloads

[Guided setup](SETUP.md) records database and Temporal choices for humans and agents. [Temporal execution](TEMPORAL.md) is optional and uses an externally provisioned service. Native rendering and custom agent activities live in `apps/native`; API authentication, permissions and application data remain in API Workers. Cloudflare Workflows reserve credits, wait for native results, settle/release holds and notify users. Domain-owned native job and outbox delivery tables preserve idempotency, tenant placement and separate consumer acknowledgement. Postgres dispatch uses a dedicated direct `LISTEN` session; D1 uses a push Queue and authenticated HTTP dispatcher.

See [CRUD.md](CRUD.md), [METERED-JOBS.md](METERED-JOBS.md) and [OBSERVABILITY.md](OBSERVABILITY.md) for factory coverage, `@tx-agent-kit/query` cursor resources, native budgets and distributed telemetry.

[Operation policy](OPERATION-POLICY.md) centralises access, declared effects, credential grants, discovery and transport exposure. [Harness commands](HARNESS.md) own worktree lifecycle and provider replay diagnostics.
