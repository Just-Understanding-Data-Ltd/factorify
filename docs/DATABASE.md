# Choose the database

Both Postgres and D1 configurations include the same switch command. Branch presets select an implementation; each new project still asks the user to decide.

```sh
pnpm install --frozen-lockfile
pnpm scaffold:database             # asks Postgres or D1
pnpm scaffold:database postgres    # explicit Postgres / Hyperdrive choice
pnpm scaffold:database d1          # explicit D1 choice
pnpm scaffold:database status
```

`database.config.json` is the committed decision. The command updates the native driver (`drizzle-orm/node-postgres` or `drizzle-orm/d1`), schema factories, Wrangler database bindings in every configured environment, and the decision block in `AGENTS.md`. It then generates migrations for the selected engine. `CLAUDE.md` links to the same file. An agent must ask if the decision is unset and honour it once recorded. Commit the changed files with the project.

Switching does not copy data, drop databases or change Git branches. Migration histories remain in `packages/db/migrations/d1` and `packages/db/migrations/postgres`. Binding IDs are retained in `database/bindings.json`, which contains identifiers only. Domain table declarations (`schema.ts` and `schema.internal.ts`) and project-specific non-database resources stay intact. Stop the worktree runtime before switching. Review changes to the two generated runtime files before reselecting a provider, since the command regenerates them from `database/providers`.

New projects can choose during generation:

```sh
pnpm scaffold:project my-app example.com --database postgres
```

Omit `--database` to leave the user decision unset. This also generates `.env.postgres.dev`, `.env.postgres.staging` and `.env.postgres.prod` templates containing 1Password references only.

## D1

```sh
pnpm scaffold:database d1
pnpm db:migrate:local
pnpm cli org list
pnpm dev
```

D1 retains cached Drizzle clients (`drizzle-orm/d1`) and atomic native batches. Local worktree storage lives in ignored `state/d1`. Run `pnpm provision staging` to create remote D1 resources for a scaffolded project.

## Postgres and Hyperdrive

Postgres owns all application tables. The control database holds authentication, organizations, directory placement, global feedback and billing; tenant databases hold private domain data, outbox/email, native jobs and immutable credit history. Keep the control database separate from tenant databases. Two tenant bindings can point at the same database if desired. Queries retain explicit `tenantId` predicates.

The shared schema factories produce native Postgres tables with boolean, timestamptz, bigint and JSONB columns, paired with `drizzle-orm/effect-schema` for Effect 4 schema derivation. Better Auth uses the Postgres adapter. Worker requests and each durable Workflow step own their `node-postgres` connections and close them on completion. The driver uses Workers' native Node-compatible sockets with `nodejs_compat`. Financial batches retry serialization conflicts and use serializable transactions, tenant account locks and Postgres triggers. Cloudflare queues, Workflows, KV, R2, Durable Objects and rate limiters remain available.

`pnpm infra:ensure`, `pnpm worktree:create` and `pnpm worktree setup <branch>` provision schemas and restricted credentials on a shared repository-owned Postgres server. See [worktree isolation](WORKTREES.md). Managed local connections are automatic. Explicit deployed origin connections use these variables through 1Password:

```text
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_CONTROL_DB
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_SHARD_0
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_SHARD_1
```

Each value is a full Postgres connection URL, including username and password. Keep these outside Git. Local Hyperdrive forwards directly to those databases, as described in [Cloudflare's local development guide](https://developers.cloudflare.com/hyperdrive/configuration/local-development/).

```sh
op run --env-file=.env.postgres.dev -- pnpm db:migrate:local
op run --env-file=.env.postgres.dev -- pnpm cli org list
op run --env-file=.env.postgres.dev -- pnpm dev
```

For an existing clone, create equivalent 1Password reference templates for your own service vault. No database server or credential is required merely to run `scaffold:database`.

For staging or production, create the three origin databases first. Set `POSTGRES_CONTROL_DB_URL`, `POSTGRES_SHARD_0_URL` and `POSTGRES_SHARD_1_URL` using the matching 1Password template. Provisioning creates Hyperdrive resources with query caching disabled for consistent authentication and financial reads, records their IDs and shares them between API and jobs Workers. It does not create an origin Postgres server.

```sh
op run --env-file=.env.postgres.staging -- pnpm provision staging
op run --env-file=.env.postgres.staging -- pnpm deploy:staging
```

Deployment applies migrations directly to the origin and uses Hyperdrive for Worker traffic. Postgres connection credentials are not uploaded as Worker secrets; Hyperdrive manages them. Application secrets still use `.env.staging` or `.env.prod`. The driver follows [Cloudflare's node-postgres guidance](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-drivers-and-libraries/node-postgres/).

`pnpm cli dev reset --yes` clears this worktree's platform state and personas; it never drops an external Postgres database. To fully reset Postgres, recreate only your own worktree databases and reapply migrations.

## Verification

```sh
pnpm test
pnpm test:frontend
pnpm test:integration
pnpm test:build
pnpm lint
pnpm type-check
```

D1 tests use isolated workerd storage. Postgres tests start and remove an invocation-owned `postgres:17-alpine` Docker container (or isolated test schemas via `@tx-agent-kit/testing/postgres`), apply real migrations to three disposable databases and run the same services in workerd. Docker must be available for containerized Postgres integration tests. Tests never use your development connection variables or a live provider.

Legacy container data is preserved and requires an explicit reset before adopting shared schemas; see [WORKTREES.md](WORKTREES.md).
