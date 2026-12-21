# Project setup

After cloning, run `pnpm install`, then `pnpm run setup`. The human wizard uses the same `@clack/prompts` package as tx. It asks for undecided database, Temporal and observability choices, an environment, and the external connection details. Cancelling before the final answer changes no configuration.

Agents use the same implementation with flags:

```sh
pnpm --silent run setup --database postgres --temporal no --observability console --non-interactive --json
pnpm --silent run setup --database postgres --temporal yes \
  --environment local --address localhost:7233 --namespace default \
  --tls no --auth none --observability console --non-interactive --json
```

`pnpm run setup help` lists every flag. `--json` also disables prompts. Missing choices or invalid connection settings produce `{ "ok": false, "missing": [...] }` and exit 2 before configuration is changed. Generator logs go to stderr; stdout contains one JSON result when pnpm runs with `--silent`.

The database choice lives in `database.config.json`. Temporal's enabled/disabled/undecided choice and non-secret environment configuration live in `execution.config.json`. Per-environment telemetry choices live in `observability.config.json`. These decisions are recorded in `AGENTS.md`, which `CLAUDE.md` links to. Agents must ask the user when a decision is unset, state saved choices when planning platform work, and respect those choices until the user requests a switch.

Setup is resumable: saved choices are reused, existing environment settings become defaults, and other environments are preserved. Re-running it does not replace project workflow/activity registrations. `pnpm scaffold:database postgres|d1` remains available and also updates native dispatch bindings to match the selected database. Stop this worktree's dev runtime, native dispatcher and workers before changing setup. A database switch changes code and bindings; it does not migrate existing data.

For a new project, `pnpm scaffold:project <name> <domain>` resets both decisions and removes inherited native connection settings. Run setup in that project before platform work.

Follow the numbered checklist printed by setup:

1. Initialise local shared infrastructure and this worktree with `pnpm infra:ensure`; see [WORKTREES.md](WORKTREES.md). Configure deployed database origins using [DATABASE.md](DATABASE.md).
2. If enabled, supply the existing Temporal service and run the native setup steps in [TEMPORAL.md](TEMPORAL.md).
3. Configure app/provider secrets through 1Password, provision the chosen environment and follow [DEPLOYMENT.md](DEPLOYMENT.md).
4. Set up the selected telemetry mode using [OBSERVABILITY.md](OBSERVABILITY.md). Local environments support console logging or the isolated Collector stack. Staging and production use GCP through your Collector, or explicit `off`; deployment ingestion requires the GCP canary.

`pnpm run setup doctor --environment local` is read-only and returns unresolved decisions, configuration issues and next steps. Add `--connect` under `op run` to verify the existing Temporal namespace, direct Postgres connections and NOTIFY migration, plus bridge connectivity. Doctor does not provision resources, create a tenant or start a workflow. `--json` works here too. Remote environments must have real database/Hyperdrive bindings before deployment.

```sh
op run --env-file=.env.temporal.dev -- pnpm run setup doctor --connect
```

Smoke is a separate, explicit write. It requires a running worker and uses no paid rendering or agent provider. See the distinction between worker smoke and full application jobs in [TEMPORAL.md](TEMPORAL.md).
