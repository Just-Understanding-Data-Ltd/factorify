# Control plane on Drizzle

Status: proposed, with a working proof of concept (`workflow_schedules`) on branch `sw/drizzle-convergence`.
Decisions needed: section 7.

## 1. Problem

Factorify has two database stacks.

- **Edge** (Cloudflare D1, or Postgres through Hyperdrive). Drizzle tables live in the owning domain (`packages/domains/<owner>/src/schema.ts`), domain services run the queries, and `lint:project` enforces one owner per table, tenant columns, test-factory coverage and no raw database access outside domains.
- **Control plane** (what the production factory runs on: `apps/control-plane` on the server, node:sqlite in WAL mode, `~/.local/state/factorify/factorify.db` by default). It has 37 tables created by hand-written DDL in `packages/application/src/control-plane/db/migrations.ts` and queried by hand-written SQL in ten `*-repo.ts` files plus `queues-andon.ts`, `workflow-engine.ts` and `plugins.ts`. Rows are TypeScript interfaces asserted with `as`.

The control plane therefore has no table ownership, no compiler-checked rows and its own migration mechanism. The original specification requires the SQLite control plane to stay compatible with the Drizzle `sqliteTable` schema, every table to keep tenant columns, and a Postgres upgrade path. The `agent-kit/no-raw-sql` rule now bans SQL outside domain packages, with the control-plane files on a legacy list that may only shrink.

Goal: Drizzle types every row, domains own the tables and the queries, `packages/application` holds the use cases, and the repository layer disappears.

## 2. Inventory and column diff

Legend: `?` marks a nullable column. "Edge" is the existing domain table of the same concept. Edge scaffold tables store camelCase SQL column names (`factoryId`), `tenant_id`, and an integer `created_at` (epoch ms); the control plane uses snake_case names and ISO-8601 TEXT timestamps. That difference applies to every pair below and is not repeated.

### 2.1 Tables whose name collides with an edge table

These nine names exist in both databases with different shapes. They are the main obstacle (section 6, step 4): the ownership, factory and drizzle-kit tooling key tables by name, so one name cannot have two declarations.

| Control-plane table | Edge table (owner) | Only in control plane | Only on the edge | Same concept, different column |
|---|---|---|---|---|
| `queues` (13) | `queues` (queues) | `consecutive_failures`, `last_failure_sig?`, `updated_at`, `spend_cap_millicents?` | `tenant_id`, `created_at`, `slug`, `name`, `rttMinMs`, `lastSignal`, `configJson` | `cwnd` = `currentCwnd`; `rtt_ewma_ms?` REAL = `rttEwmaMs` INTEGER NOT NULL |
| `factories` (11) | `factories` (factories) | `default_rubric_id`, `approval_mode`, `auto_approve_min_score?`, `plugin_id`, `updated_at`, `payload_schema_json` | `tenant_id`, `created_at`, `slug`, `status`, `armSpaceJson`, `banditPolicyJson`, `defaultRubricIdsJson` | `output_type` = `outputType`; `stages_json` = `stagesJson` |
| `factory_runs` (28) | `factory_runs` (factory-runs) | `title`, `priority`, `input_sha256`, `timeline_ast_json?`, `leased_by_worker?`, `lease_expires_at?`, `blocker_count?`, `human_verdict?`, `attempts`, `updated_at`, `published_at?`, `parent_run_id?`, `parent_stage_id?`, `root_run_id?`, `depth` | `tenant_id`, `slug`, `outputType`, `stageStateJson`, `durationMs` | `rubric_score?` REAL = `score0to100` INTEGER; `final_artifact_uri?`/`final_artifact_sha256?` = `artifactUri`/`artifactSha256` (NOT NULL); `last_error?` = `errorMessage` |
| `rubrics` (6) | `rubrics` (rubrics) | `updated_at` | `tenant_id`, `created_at`, `slug`, `sha256`, `appliesToOutputTypesJson`, `samples` | `pass_threshold` REAL = `passThreshold` INTEGER |
| `eval_results` (11) | `eval_results` (eval-results) | `blocker_ids_json` | `tenant_id`, `stageId`, `blockerCount` | `overall_score` REAL = `overallScore` INTEGER; `passed` 0/1 = boolean; `criteria_json` = `criteriaScoresJson`; `artifact_sha256?` = `artifactSha256` NOT NULL |
| `annotations` (10) | `annotations` (annotations) | `factory_id`, `tags_json`, `ai_passed?` | `tenant_id`, `rubricId`, `artifactSha256`, `timestampSec` | `reviewer` = `annotatorEmail`; `note?` = `notes`; `criterion_overrides_json` = `criteriaOverridesJson` |
| `bandit_arms` (12) | `bandit_arms` (bandit-arms) | `parent_arm_id?`, `optimizer?`, `updated_at` | `tenant_id`, `created_at`, `name`, `rewardSqSumMilli`, `externalMetricsJson` | `config_json` = `armVectorJson`; `reward_sum` REAL = `rewardSumMilli` INTEGER (x1000) |
| `agents` (9) | `agents` (agents) | `updated_at` | `tenant_id`, `created_at`, `slug`, `name`, `fallbackSlugsJson`, `status`, `reserveFloorPct` | percentages REAL nullable = INTEGER NOT NULL; `resets_at?` = `resetsAt` NOT NULL |
| `audit_log` (7) | `audit_log` (audit) | `resource_type`, `detail_json`, immutability triggers | `tenant_id` | `actor` = `actor_id` |

No code reads or writes the control-plane `agents` and `eval_results` tables today (the edge ones are served by `EdgeApi`).

### 2.2 Tables with an edge counterpart under another name

| Control-plane table | Edge table (owner) | Diff |
|---|---|---|
| `spend_entries` (9) | `spend` (spend) | Control plane only: `units_json`. Edge only: `tenant_id`, `stageId`, `armId`, `model`, `unit`, `cached`, `note`. Same concept: `millicents` = `costMillicents`; `units_json` vs `units` INTEGER. Control-plane `run_id`, `queue_id`, `factory_id` are nullable, edge ones NOT NULL. |
| `workflow_schedules` (21) | `automations` (automation) | Overlapping idea (a timer that fires work), different model: cron + timezone + overlap policy + batch versus a fixed `intervalMs`. Not a merge candidate. |
| `workers` (15), `worker_heartbeats` (8) | `hosts` (hosts) | A worker is a registered process on a host; `hosts` is the machine (`sshTarget`, `gpuCores`, `ramGb`). Related, not the same table. |

### 2.3 Control-plane only (no edge table)

`workflow_journal` (9), `approval_gates` (13), `artifacts` (11), `alerts` (9), `run_metrics` (11), `annotation_views` (4), `agent_sessions` (12), `agent_threads` (8), `run_spans` (15), `factory_events` (14, immutable by trigger), `run_enrichments` (14), `run_activities` (21), `agent_messages` (11), `agent_stream_items` (18), `provider_quotas` (6), `workflow_signals` (13), `workflow_views` (3), `workflow_schedules` (21), `provider_credentials` (15), `provider_oauth_flows` (11), `webhook_triggers` (17), `webhook_deliveries` (7), `benchmark_suites` (7), `benchmark_cases` (9), `benchmark_runs` (8). These can move to Drizzle without touching the edge.

No control-plane table has `tenant_id` or `organization_id`. In SQLite a TEXT PRIMARY KEY accepts NULL unless declared NOT NULL; the live DDL does not declare it, Drizzle does.

## 3. Ownership map

| Owner domain | Control-plane tables |
|---|---|
| `factories` | `factories`, `workflow_schedules` (done), `workflow_views`, `webhook_triggers`, `webhook_deliveries`, `benchmark_suites`, `benchmark_cases`, `benchmark_runs` |
| `factory-runs` | `factory_runs`, `workflow_journal`, `approval_gates`, `workflow_signals`, `run_activities`, `run_spans`, `artifacts`, `run_metrics`, `run_enrichments`, `factory_events` |
| `queues` | `queues` |
| `hosts` | `workers`, `worker_heartbeats` |
| `agents` | `agents`, `agent_sessions`, `agent_threads`, `agent_messages`, `agent_stream_items`, `provider_credentials`, `provider_oauth_flows`, `provider_quotas` |
| `bandit-arms` | `bandit_arms` |
| `rubrics` | `rubrics` |
| `eval-results` | `eval_results` |
| `annotations` | `annotations`, `annotation_views` |
| `spend` | `spend_entries` |
| `audit` | `audit_log`, `alerts` (see question 7) |

The placements follow where the pure logic already lives (`factory-runs` has `metrics.ts`, `enrichment.ts`, `instrumentation.ts`; `factories` has `schedule.ts`, `webhook-trigger.ts`, `benchmark.ts`, `workflow-view.ts`; `agents` has the OAuth adapters).

## 4. Target layering

Today a request crosses five layers:

```
HTTP route / CLI / MCP
  -> use case (packages/application/src/control-plane/use-cases)
    -> *-repo.ts (hand-written SQL, row interfaces, `as` casts)
      -> SqliteDb wrapper (exec/run/get/all/getRow/allRows/withImmediateTx)
        -> node:sqlite
```

Target, three layers we write plus the driver:

```
thin adapter: HTTP route, CLI command, MCP tool (generated from the use-case registry, no logic)
  -> application use case: composes domain services, audit, instrumentation, the event bus,
     maps domain errors to ControlPlaneError
    -> domain service on Drizzle: owns its tables, rules and typed errors
      -> drizzle-orm/node-sqlite -> node:sqlite
```

What disappears:

- every `*-repo.ts` in `packages/application/src/control-plane/db`;
- the row interfaces (`WorkflowScheduleRow`, `RunRow`, ...): a row is `typeof table.$inferSelect`;
- the `SqliteDb` query helpers (`exec`, `run`, `get`, `all`, `getRow`, `allRows`, `withImmediateTx`) and `decodeRow`; `SqliteDb` keeps only open, `orm`, backup and close, and moves to `packages/runtime/src/providers/node-sqlite`;
- `migrations.ts` (replaced by Drizzle migrations, section 5.5).

Cross-domain work (a schedule creates a queue and runs; a webhook does the same) is either a domain service calling public sibling services inside the caller's transaction (what the proof of concept does), or an application use case that opens the transaction and calls several domain services. Use the first when one aggregate drives the work and its rules decide everything (the schedule's overlap policy), the second when the workflow belongs to no single domain.

`ControlPlaneDeps` keys become domain service names (`schedules`, not `schedulesRepo`). The proof of concept keeps `schedulesRepo` only because the existing tests that pin it had to pass unchanged.

### 4.1 Column keys

Control-plane Drizzle tables use the column name as the property key (`factory_id: text("factory_id")`). The selected row is then exactly the snake_case record the HTTP API, the workbench and the generated OpenAPI already use, so there is no mapping layer and no wire change. Edge tables use camelCase keys. Converging the two conventions is a wire-contract change and belongs with question 2.

### 4.2 Where tables are declared

Control-plane tables go in a third per-domain file, `src/schema.control-plane.ts`, exported as `controlPlaneTables` and registered in `packages/db/src/control-plane.ts` (`controlPlaneSchema`, `controlPlaneOwnership`). A separate file keeps them out of `drizzle.tenant.config.ts` and `drizzle.control.config.ts`, which glob `schema.ts` and `schema.internal.ts` and would otherwise put control-plane tables into D1 or Postgres migrations. A later `drizzle.control-plane.config.ts` globs only `schema.control-plane.ts` (section 5.5).

## 5. Driver, Effect and transactions

### 5.1 Choice: `drizzle-orm/node-sqlite`

| | `drizzle-orm/node-sqlite` | `drizzle-orm/effect-sqlite-node` |
|---|---|---|
| Connection | wraps the existing `DatabaseSync`, so new services and legacy repos share one connection and one transaction during the move | needs `@effect/sql-sqlite-node` (not installed) and its own `SqliteClient`, so a second connection to the same WAL file until every repo has moved |
| Transactions | synchronous: `db.transaction(fn, { behavior: "immediate" })` issues `BEGIN IMMEDIATE`, exactly what `withImmediateTx` does today | Effect-native `transaction(tx => Effect)`; Effects can run inside the transaction |
| Results | typed and synchronous (`.all()`, `.get()`, `.run()` return values, verified on rc.4) | Effects failing with `EffectDrizzleQueryError` |
| Consistency | matches AGENTS.md, which uses the plain drivers (`node-postgres`, `d1`), not the `effect-*` ones | new pattern |

Recommendation: `drizzle-orm/node-sqlite` now. Revisit `effect-sqlite-node` once no legacy repo remains, if a transaction ever needs to run an Effect (it does not today; every control-plane transaction body is synchronous).

### 5.2 How it fits Effect

- `SqliteDb.orm` is a Drizzle client over the same `DatabaseSync`. `@tx-agent-kit/runtime` exports `ControlPlaneSqlite` (the database or a transaction on it), so domain functions accept either and join the caller's transaction.
- A domain service's public methods return `Effect`. The synchronous Drizzle body runs inside one `Effect.try`, which turns a thrown driver or decode error into the domain's tagged error. `describeSqliteFailure` keeps a duplicate key a `conflict` (it reads the SQLite error behind Drizzle's `DrizzleQueryError`), so HTTP still answers 409.
- Not-found and rule failures are typed values returned from the transaction body (`undefined`, a discriminated result), never thrown.
- The service is a plain constructor (`makeWorkflowSchedules(db)`) because the control plane composes plain objects in `ControlPlaneDeps`. When the control plane moves to Layers, each becomes a `Context.Service` with a `Live` Layer in the domain's `service.ts`, as on the edge.

### 5.3 Transactions

`withImmediateTx(body)` becomes `db.transaction(body, { behavior: "immediate" })`. Two differences to keep in mind:

1. Drizzle's rollback is unconditional. If SQLite has already rolled back (for example `SQLITE_FULL`), the `ROLLBACK` throws and replaces the original error. `withImmediateTx` swallowed that. A small wrapper in the node-sqlite provider can restore the behaviour if it matters; record it as a known gap.
2. Nested `db.transaction` inside a transaction becomes a SAVEPOINT. Domain functions that join a caller's transaction must take the `tx` and not open their own.

### 5.4 Interim: tables that cannot have a Drizzle definition yet

`factory_runs`, `queues` and `bandit_arms` collide with edge scaffolds (2.1). Until step 4, the functions other domains need from them live in the owning domain with parameterised Drizzle `sql` and an Effect Schema decode of each row (`factory-runs/control-plane-runs.ts`, `queues/control-plane-queues.ts`, `bandit-arms/run-arm.ts`). Callers keep the signatures when the bodies switch to the converged tables.

### 5.5 Migrating the live database

Constraints: non-destructive, reversible, backed up first, no data loss, on a database that the running control plane holds open in WAL mode.

**Phase A, now until every table is declared: the hand-written DDL stays the authority.** Each table moved to Drizzle must describe the live table exactly. `drizzle-parity.test.ts` checks every registered control-plane table against the DDL (column names, types, NOT NULL, defaults, indexes) after `runMigrations`. No migration runs on the live database in this phase. This is what the proof of concept does.

**Phase B, baseline.** When all 37 tables are declared:

1. Add `drizzle.control-plane.config.ts` (`dialect: "sqlite"`, schema `packages/domains/*/src/schema.control-plane.ts`, out `packages/db/migrations/control-plane`) and generate one baseline migration. Declare the partial indexes (`idx_approvals_pending_unique`, `idx_activities_child`) with `index().where()` and the `run_enrichments` composite unique with `unique().on()`, then hand-edit the migration to add what drizzle-kit does not model: the four immutability triggers on `audit_log` and `factory_events`.
2. Test: apply the baseline to an empty database, apply `migrations.ts` to another, and compare `sqlite_master` and `PRAGMA table_info/index_list/index_info` for every table. They must match except for NOT NULL on TEXT primary keys.
3. On the live database: back up (below), check that no TEXT primary key holds NULL (`SELECT COUNT(*) FROM <t> WHERE <pk> IS NULL` per table; expected 0), then run Drizzle's migrator once with `init: true`. With an empty `__drizzle_migrations` and exactly one local migration it records the baseline as applied without executing it. No table is touched.
4. Startup then calls the node-sqlite `migrate()` instead of `runMigrations`. `migrations.ts` and its `ensureColumns`/`DATA_REPAIRS` are deleted; the one data repair (`cost_kind 'cash' -> 'billed'`) has already run on the live database and is idempotent, so it is dropped, not ported.

**Phase C, tenant columns (first real Drizzle migration).**

- Add `tenant_id TEXT NOT NULL DEFAULT '<local tenant>'` to every table (question 3 decides the value). SQLite allows `ALTER TABLE ... ADD COLUMN` with a NOT NULL column that has a non-null default, so drizzle-kit emits one `ADD COLUMN` per table: no table rebuild, no data copy, existing rows read the default.
- Old binaries keep working (they name their columns on insert and ignore extra columns on read), so rolling the code back needs no schema rollback. A true down migration is `ALTER TABLE ... DROP COLUMN tenant_id` (SQLite 3.35 and later, which node:sqlite bundles), shipped as a reviewed script, not run automatically.
- Remove each table from `controlPlaneTablesAwaitingTenantId` as it gains the column; `lint:project` fails if the list keeps a table that has it.
- Tenant-scoped indexes (`tenant_id` leading) wait until a second tenant exists; adding them later is an online `CREATE INDEX`.

**Every live migration, the runbook.**

1. Stop the control-plane service. Studio workers lose their leases and retry; nothing is lost because claims are lease-fenced.
2. Snapshot with the existing `vacuumBackup` (`VACUUM INTO` plus `PRAGMA integrity_check`), record its SHA-256, copy it off the box (the R2 backup path), and record `SELECT COUNT(*)` for every table.
3. Check free disk space is at least twice the database size (a rebuild migration copies a table).
4. Run the migration (a new explicit migrate command, or the startup migrator; question 9) inside its single transaction.
5. Verify: `PRAGMA integrity_check` is `ok`, row counts match, the parity test's comparison passes against the live file, `GET /health` is green.
6. Start the service. To roll back: stop, restore the snapshot file, start the previous binary. Writes after the snapshot are lost, which is why the service stays stopped between steps 2 and 6.

Migrations that rebuild a table (drizzle-kit does this for changes SQLite cannot `ALTER`) drop that table's triggers; they must be re-created in the same migration. The control plane has no foreign keys today; if any are added, note that `PRAGMA foreign_keys = OFF` is ignored inside the migrator's transaction.

## 6. Order of work

Each step is one PR that passes the full gate, with the named tests unchanged unless the step says otherwise.

| Step | Change | Leaves the no-raw-sql legacy list | Risk |
|---|---|---|---|
| 0 (this branch) | `SqliteDb.orm`, `ControlPlaneSqlite`, `schema.control-plane.ts` lint support, control-plane registry, tenant_id ratchet, parity test; `workflow_schedules` on Drizzle in `factories`; arm selection to `bandit-arms`; run lookups to `factory-runs`; queue ensure to `queues` | `db/auto-arm.ts` (deleted), `db/schedules-repo.ts` (no SQL left) | Low: schedules tests unchanged and green |
| 1 | Rename the dep `schedulesRepo` to `schedules`, update the two schedules tests, delete `db/schedules-repo.ts`. Add a nullable `schedule_id` column to `factory_runs` (Phase A additive change through `migrations.ts`) and replace the `json_extract(manifest_json, '$.scheduleId')` lookup | none new | Low |
| 2 | Non-colliding groups, one domain each: `webhook_triggers`/`webhook_deliveries` (factories); `provider_credentials`/`provider_oauth_flows`/`provider_quotas` (agents); `run_enrichments`, `factory_events` (factory-runs); `benchmark_*` (factories) | `webhooks-repo.ts`, `provider-credentials-repo.ts`, `enrichment-repo.ts`, `instrumentation-repo.ts`, `benchmarks-repo.ts` | Low to medium: behaviour drift in rewritten queries; keep each area's existing tests unchanged |
| 3 | The remaining control-plane-only tables: `workers`, `worker_heartbeats` (hosts); `workflow_journal`, `approval_gates`, `workflow_signals`, `run_activities`, `run_spans`, `artifacts`, `run_metrics` (factory-runs); `agent_*` (agents); `annotation_views`, `workflow_views`; `alerts` | `signals-repo.ts`; parts of the others | Medium: the workflow engine's transactions are the most intricate |
| 4 | Resolve the nine name collisions (question 1), then declare `queues`, `factories`, `factory_runs`, `rubrics`, `eval_results`, `annotations`, `bandit_arms`, `agents`, `audit_log`, `spend_entries`, and switch the interim `sql` functions of 5.4 to them | `execution-repo.ts`, `enterprise-repo.ts`, `hierarchy-repo.ts`, `telemetry-repo.ts`, `plugins.ts`, `queues-andon.ts`, `workflow-engine.ts` | High: touches the edge API, its DTOs, the web app and D1 migrations |
| 5 | Baseline Drizzle migrations (Phase B); delete `migrations.ts` | `db/migrations.ts` | Medium: one-off live operation, runbook above |
| 6 | `tenant_id` on every table (Phase C); empty the awaiting list | none | Low: additive |
| 7 | Move the slimmed `SqliteDb` (open, PRAGMAs, `VACUUM INTO`, close) to `packages/runtime/src/providers/node-sqlite` | `db/sqlite.ts` | Low |

### 6.0 Progress (2026-12-21)

- **Steps 0 to 2: done.** `schedules`, `webhooks`, `benchmarks`, `providerCredentials`, `enrichmentRepo` and `instrumentation` are domain services on Drizzle. Their repo files are deleted and off the legacy list. The `json_extract` schedule lookup is gone. The nullable `schedule_id` column was not added, because no step may change `migrations.ts`.
- **Step 3: mostly done.** These tables are on Drizzle in their owning domains:
  - `factory-runs`: `workflow_journal`, `approval_gates`, `workflow_signals`, `run_activities`, `run_metrics`.
  - `agents`: `agent_messages`, `agent_stream_items`, `agent_sessions`, `agent_threads`, `provider_quotas`.
  - `factories`: `workflow_views`.
  - `annotations`: `annotation_views`.

  `signals-repo.ts` and `hierarchy-repo.ts` are deleted, and `telemetry-repo.ts` touches only colliding tables. Still to do: `workers` and `worker_heartbeats` (hosts), `artifacts` and `run_spans` (factory-runs), and `alerts` (`audit` by default until question 7 is answered).
- **22 tables** are on Drizzle and listed in `controlPlaneTablesAwaitingTenantId`. The parity test covers every one of them.
- **Step 4 needs question 1** before any colliding table moves.

### 6.1 How each remaining legacy file leaves the list

| Legacy file | What it does today | Where it goes | Step |
|---|---|---|---|
| `packages/application/src/control-plane/db/auto-arm.ts` | arm lookup and bandit sampling | deleted; `bandit-arms/run-arm.ts` | 0 (done) |
| `.../db/schedules-repo.ts` | schedules | no SQL left (one binding line); deleted with the dep rename | 0 / 1 |
| `.../db/webhooks-repo.ts` | `webhook_triggers`, `webhook_deliveries`; reads `factories`, writes `queues`, `factory_runs` | `factories` webhook service; run and queue writes through the 5.4 functions | 2 |
| `.../db/provider-credentials-repo.ts` | `provider_credentials`, `provider_oauth_flows` | `agents` provider-credentials service (keeps `secrets-crypto` in application as the cipher it is given) | 2 |
| `.../db/enrichment-repo.ts` | `run_enrichments` | `factory-runs` enrichment service | 2 |
| `.../db/instrumentation-repo.ts` | append-only `factory_events` | `factory-runs` instrumentation service (the bus emit stays in the use case) | 2 |
| `.../db/benchmarks-repo.ts` | `benchmark_*`; reads `factory_runs`, writes `bandit_arms` | `factories` benchmark service, plus `bandit-arms` and `factory-runs` functions | 2 (arm write switches in 4) |
| `.../db/signals-repo.ts` | `workflow_signals`, `approval_gates`, `annotations`, `factory_runs` | `factory-runs` signals and approvals service; annotation write via `annotations` | 3 / 4 |
| `.../db/hierarchy-repo.ts` | `run_activities`, `agent_messages`, `agent_stream_items`, `provider_quotas`, reads `factory_runs`, `artifacts`, `agent_sessions` | `factory-runs` (activities, child runs), `agents` (messages, stream items, quotas) | 3 / 4 |
| `.../db/execution-repo.ts` | `factory_runs` claim and lease, `queues`, `workers`, `artifacts`, `alerts`, `worker_heartbeats` | `factory-runs` (claim, lease, artifacts), `queues`, `hosts` (workers, heartbeats), alerts owner | 3 / 4 |
| `.../db/enterprise-repo.ts` | `audit_log`, `run_spans`, `worker_heartbeats`, `workflow_journal`, `approval_gates`, `queues`, `factory_runs` (retention, audit) | `audit` (audit log), `factory-runs` (spans, journal), `hosts`; retention sweeps as an application use case over those services | 3 / 4 |
| `.../db/telemetry-repo.ts` | `run_metrics`, `annotations`, `annotation_views`, `bandit_arms`, `agent_sessions`, `agent_threads`, `spend_entries`, `workflow_views`, reads `factories`, `factory_runs`, `rubrics` | split across `factory-runs`, `annotations`, `bandit-arms`, `agents`, `spend`, `factories` | 3 / 4 |
| `.../control-plane/plugins.ts` | seeds `factories`, `rubrics`, `annotation_views`, `bandit_arms` from vertical plugins | upserts through those domains' services; the plugin loader stays in application | 4 |
| `.../control-plane/queues-andon.ts` | queue push, child spawn, worker completion across `queues`, `factory_runs`, `artifacts`, `bandit_arms`, `spend_entries`, `run_activities` | application use cases composing `queues`, `factory-runs`, `bandit-arms`, `spend` | 4 |
| `.../control-plane/workflow-engine.ts` | durable workflow orchestration over the journal, approvals, signals, activities, sessions, messages | orchestration stays in application; every read and write goes through `factory-runs` and `agents` services | 3 / 4 |
| `.../db/migrations.ts` | hand-written DDL | Drizzle migrations in `packages/db/migrations/control-plane` | 5 |
| `.../db/sqlite.ts` | the driver: opens node:sqlite, PRAGMAs, `VACUUM INTO`, transactions | `packages/runtime/src/providers/node-sqlite` (infrastructure, exempt) once the query helpers are gone | 7 |
| `packages/application/src/email-jobs.ts` | edge D1 `prepare` on `email_sends`, `email_preferences` | `email` domain service on its existing Drizzle tables | any time (edge, independent) |
| `packages/application/src/maintenance-jobs.ts` | edge `domain_events`, `event_deliveries`, `credit_reservations`, `budget_fundings`, `native_jobs` | `outbox` and `credits` domain services | any time |
| `packages/application/src/automation-jobs.ts` | edge `automations`, `automation_runs`, `member` | `automation` and `organization` domain services | any time |
| `apps/api/src/native-bridge.ts` | readiness probes `SELECT 1 FROM tenant_locations` / `native_jobs` | a `ready` method on the `tenancy` and `native-jobs` services (`select().from(t).limit(0)`) | any time |
| `apps/native/src/listener.ts` | Postgres outbox claim with `FOR UPDATE SKIP LOCKED` | `outbox` service on node-postgres (`.for("update", { skipLocked: true })`) | any time |
| `apps/native/src/setup-checks.ts` | `current_schema()`, `pg_trigger` check | `packages/runtime/src/providers/postgres` (infrastructure) or the `outbox` service for its trigger | any time |

### 6.2 Risks

- **drizzle-orm 1.0.0-rc.4 is a release candidate.** The synchronous node-sqlite result types are relied on; pin the version and keep the parity and service tests as the canary on upgrade.
- **Query drift.** Each rewritten query can change ordering, NULL handling or limits. Mitigation: move one area per PR, keep that area's existing tests unchanged, mutation-check new tests.
- **Name collisions reach the edge.** Step 4 changes edge DTOs, `EdgeApi`, the web app and D1 migrations. It needs question 1 answered first.
- **Two key conventions** (snake_case on the control plane, camelCase on the edge) until question 2 is settled.
- **Live migration.** Covered by the runbook. The biggest tables (`factory_events`, `agent_stream_items`, `run_activities`) make any rebuild migration slow and disk-hungry; avoid rebuilds on them.
- **Rollback masking** in Drizzle transactions (5.3).
- **SQLite-only SQL** (`json_extract`, `INSERT OR IGNORE`, `datetime`) in queries blocks the Postgres path; step 1 removes `json_extract` from the schedule linkage, and new code uses Drizzle builders (`onConflictDoNothing`) instead.

## 7. Decisions for the maintainer

1. **Name collisions.** Do the edge D1 tables `queues`, `factories`, `factory_runs`, `rubrics`, `eval_results`, `annotations`, `bandit_arms`, `agents`, `audit_log` hold production data? Recommended: converge on the control-plane shape (it is what production runs on) plus `tenant_id`, regenerate the edge DTOs from it, and recreate the edge tables if they are empty. Alternative: rename or drop the edge scaffolds.
2. **Column keys.** Keep column-name keys on control-plane tables, so the snake_case HTTP contract is unchanged (recommended for now), or move to camelCase keys with a versioned control-plane API?
3. **Tenant columns.** Use `tenant_id` only, equal to the organization id as the edge already does (recommended), or add a separate `organization_id`? Which value do existing rows get (for example `local`, or a configured `controlPlane.tenantId`)?
4. **Postgres path.** Keep `sqliteTable` for the control plane with dialect-neutral column types and generate `pgTable` twins when the move happens (recommended), or declare control-plane tables with the preset-switched `table` from `@tx-agent-kit/runtime/schema` now?
5. **Driver.** `drizzle-orm/node-sqlite` (recommended) or `drizzle-orm/effect-sqlite-node`?
6. **Unused tables.** No code touches the control-plane `agents` and `eval_results`. Drop them in the baseline, or keep them for planned work?
7. **Alerts owner.** `audit` (with notifications), `queues` (andon and dead-letter alerts) or a new operations domain?
8. **Timestamps.** Keep ISO TEXT on the control plane (no data rewrite; recommended) and convert at the edge boundary, or rewrite to epoch-ms INTEGER to match the edge?
9. **Migration trigger.** Run Drizzle migrations automatically at control-plane startup after an automatic snapshot, or only through an explicit `migrate` command in a maintenance window (recommended for the live box)?
10. **Run linkage.** Add a `schedule_id` column to `factory_runs` (step 1) instead of reading the schedule id out of the manifest JSON?
