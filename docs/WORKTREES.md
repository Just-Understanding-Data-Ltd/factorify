# Isolated worktrees with shared local services

Local worktrees share infrastructure while keeping application state separate. D1/Postgres and Temporal enabled/disabled are independent choices. Cloudflare Workflows remain available in every configuration.

| Resource | Shared locally | Worktree-owned state |
| --- | --- | --- |
| Postgres | One repository-owned server, with control_db, shard_0 and shard_1 databases | A schema and restricted login role in each database; schema-local migration records |
| D1 | Workers tooling | Separate state/d1 persistence |
| Temporal | Your existing service and configured namespace | Prefixed rendering and agent-runtime task queues, workflow IDs and exact execution ownership records |
| KV and R2 | One local Miniflare storage process | Enforced key/object prefixes, cursors and multipart upload ownership |
| Workers and browser | Platform tooling | Queue/Workflow/service names, API/web/dispatcher ports, authentication cookies, secrets and runtime state |

The versioned identity in ignored `state/worktree.json` is reused across restarts. Its registry and shared-service state live under the primary checkout's `state/shared/`. Do not copy ignored state between checkouts. Recreating a removed worktree allocates a new identity.

## Setup for humans and agents

After cloning, install dependencies and run `pnpm run setup`. It asks for unresolved database, Temporal and observability decisions. Agents use the documented explicit flags and `--non-interactive --json`; see [SETUP.md](SETUP.md). The saved project decisions remain in the committed configuration and `AGENTS.md`/`CLAUDE.md`.

```sh
pnpm infra:ensure
pnpm dev
```

`infra:ensure` starts or reuses only this repository's shared Postgres and KV/R2 services, provisions this checkout's schema when Postgres is selected, and applies migrations. D1 needs no Postgres server. Shared-service startup is locked, readiness checked, and resumable after interruption. Credentials are generated into ignored mode-600 state and never printed. Remote secrets still use 1Password references.

The Temporal service and namespace must already exist. Setup does not start, replace, restart or stop that service. When enabled, use the same checkout for the dispatcher and the two native workers, following [TEMPORAL.md](TEMPORAL.md). Local ports, queues and database URLs come from the manifest automatically. Temporal-disabled commands refuse native execution before claiming a process slot.

```sh
pnpm worktree:create feat/example
pnpm worktree list
pnpm worktree setup feat/example --json
pnpm worktree verify feat/example --json
pnpm run setup doctor --environment local --json
pnpm run setup doctor --environment local --connect --json
```

The create command defaults to the calling checkout's exact HEAD. Worktrees live inside the primary checkout's `.worktrees/`. Setup installs dependencies, ensures the worktree's resources and seeds its own personas. Doctor is read-only, including with `--connect`; it reports resource identities and availability without provisioning missing services or exposing credentials.

Postgres connection search paths contain only the owned schema. Roles cannot read another worktree's schema, and migrations and notification channels are schema-scoped. Native processes and Cloudflare local Hyperdrive connections use the same managed URLs, overriding inherited local database variables. Staging/prod continue to use explicitly configured origin connections and Hyperdrive.

The local KV/R2 adapter uses real Miniflare storage APIs. Its authenticated broker enforces the prefix for reads, writes, listing, deletion, cursor reuse and multipart operations. Metadata, dates, checksums, binary bodies and Unicode keys survive the transport. The prefix consumes part of the provider's key-size allowance. Streaming uploads follow R2's known-length requirement; native callers can use Blob/ArrayBuffer bodies or multipart parts. Local API/dispatcher health responses identify their worktree; CLI and native bridges verify that identity before forwarding credentials. Production bindings are unchanged.

## Stop and remove

```sh
pnpm worktree stop feat/example
pnpm worktree remove feat/example
pnpm worktree remove feat/example --yes
pnpm infra:stop --yes
```

Stop verifies process command and cwd ownership before signalling this worktree's dev/native processes. Shared services remain running. Removal requires a clean, merged checkout with its runtime stopped; the first command previews removal. Run it from the primary checkout or another worktree.

Removal closes only owned Temporal executions, clears that worktree's KV/R2 data and incomplete multipart uploads, drops its Postgres schemas/role, unregisters its identity and removes its checkout and merged branch. Exact workflow IDs are recorded before dispatch, so cleanup does not depend solely on Temporal's eventually consistent visibility index. Local executions whose workers have stopped are terminated; their Temporal histories remain available. Commands, HTTP recordings and evidence are archived without local credentials. Failures retain the checkout for retry. Removal uses a guard outside the checkout and a local removal marker so no new CLI/native process starts while Git deletes a large dependency tree.

Shared infrastructure stops only through the explicit `infra:stop --yes` command. It refuses while a registered worktree has an active dev/native runtime or CLI/setup lock. Database and storage data are retained. It never stops the externally managed Temporal service or another repository's containers.

## Existing local databases

Legacy per-worktree Postgres containers are detected and preserved. New setup refuses to silently replace their data. Export any data you need, stop the worktree, then explicitly remove its legacy container through the existing worktree lifecycle and recreate the worktree. No automatic database or local-state migration is performed. External deployed databases are never reset by these commands.

## Verification

`pnpm test:hermetic` runs co-located tests on disposable infrastructure, including all four configurations on one shared Postgres server, one Temporal namespace and one KV/R2 service. Tests use real migrations, database permissions, commit notifications, SDK workers and object storage. They tear down their own services and never attach to developer infrastructure or another project's.

The pinned Mac ARM optional esbuild/Rollup packages keep clean pnpm installs from selecting an unrelated hoisted native binary. Keep those pins aligned with Wrangler and Vite/Rollup when upgrading the toolchain. Other platforms skip these optional packages.
