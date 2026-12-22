# Architecture

One control plane keeps the state. Workers connect out to it, so they can sit on any machine that can reach it.

```text
 CLI, MCP, workbench ──▶ control plane (HTTP + SQLite) ◀── workers (claim, renew, complete)
```

## Where things live

```text
packages/domains/<name>   Tables (schema.ts), rules and queries for one part of the product
packages/application      One use case per operation, the catalog that describes them, and start-up wiring
packages/config           The settings file and its defaults
packages/worker           Claims runs and carries out their workflows and stages; it speaks HTTP to the control plane
packages/runtime          The typed SQLite handle and what its failures mean
packages/testing          Builds valid table rows for tests
packages/tooling/lint     The lint rules that keep all this true
apps/control-plane        HTTP routes, MCP and the workbench's files
apps/studio-worker        Starts a worker from the environment, as a service
apps/workbench            The web interface, written with effect/ui
apps/cli                  The factorify command
verticals/<name>          Your own factories, git-ignored apart from the example
```

| Domain | Owns |
| --- | --- |
| `factories` | What a factory is: stages, transitions, schedules, webhooks, benchmarks, saved views |
| `factory-runs` | Runs and everything recorded about one: status, attempts, journal, signals, approvals, artifacts, events, spans |
| `queues` | Where runs wait, and how many run at once |
| `hosts` | Workers, their heartbeats and their lanes |
| `agents` | Agent providers, their sign-ins and quotas, sessions and transcripts |
| `rubrics`, `annotations` | How work is scored, by machine and by people |
| `bandit-arms` | Variants of a factory's settings, and which to try next |
| `spend` | Budgets |
| `audit`, `auth` | Alerts, and service accounts |

## One operation, every surface

A use case is a contract (its name, input, output, who may call it and its HTTP route) and a function. The contracts are the *catalog*, which is safe to load in a browser. From it come the HTTP routes, the MCP tools, `factorify cp <name>`, the typed client the workbench and CLI use, and the [API reference](WORKER-API.md). Adding an operation means adding one use case.

A use case names the services it needs with `Pick<ControlPlaneDeps, ...>`, so a test calls its `run` with real services on an in-memory database and no server.

## The database

SQLite through `drizzle-orm/node-sqlite`, in WAL mode, written by the control plane alone. Each table is declared once, in its owner's `schema.ts`, and `packages/application/src/control-plane/db/schema.ts` gathers them. `migrations.ts` creates and upgrades the live tables; `drizzle-parity.test.ts` holds the two equal.

A few older modules still use hand-written SQL. They are listed in `.oxlintrc.json`, and that list may only shrink. The tables they own (`factory_runs`, `queues`, `factories`, `rubrics`, `annotations`, `bandit_arms`, `spend_entries`, `audit_log`) get a Drizzle definition when they move.

## A run

1. Something queues a run: a person, an agent, a schedule, a webhook or a parent run. It keeps the factory's version and settings as they were, with a hash of both.
2. A worker with a free lane claims it under a lease and renews the lease while it works. A worker that has lost its lease can no longer change the run.
3. The worker does the stages in order and records each result, so a retry starts from the first stage that isn't done.
4. A check can send work back a stage with its notes. A person can approve, reject or send back.
5. The run ends once. Finished files are kept with their hash, and working files are deleted.

Status changes go through one state machine (`run-state-machine.ts`). The rules it keeps, modelled on Temporal's, are in [docs/tx](tx/index.md).

## Files

Finished files go to a Cloudflare R2 bucket, or to a folder the control plane and its workers share. Database backups go to R2 when it is set up.
