# Architecture

One control plane keeps the state. Workers connect out to it, so they can sit on any machine that can reach it. The README has [the picture and the words](../README.md#how-it-fits-together).

## Where things live

```text
packages/domains/<name>   Tables (schema.ts), rules and queries for one part of the product
packages/sdk              Writing workflows and review pages, and the engine that runs the workflows
packages/optimizer        The built-in workflow that proposes better instructions for an agent
packages/supervisor       The built-in workflow that looks after a factory, and what its agent is told and can do
packages/media/core       What can be asked of a model that makes images, video or audio, and how a paid job is done once
packages/media/<provider> One provider: its models as data, and the calls to its API
packages/application      One use case per operation, the catalog that describes them, and start-up wiring
packages/config           The settings file and its defaults
packages/worker           Claims runs and carries out their workflows; it speaks HTTP to the control plane
packages/providers/<name> One agent each, behind the contract in packages/providers/core
packages/runtime          The typed SQLite handle and what its failures mean
packages/testing          Builds valid table rows for tests
packages/tooling/lint     The lint rules that keep all this true
packages/tooling/worktree What `pnpm dev` and `pnpm worktree` do
apps/control-plane        HTTP routes, MCP and the workbench's files
apps/workbench            The web interface, written with effect/ui
apps/cli                  The factorify command, which also starts a worker
verticals/<name>          Your own factories, git-ignored apart from the example
```

| Domain | Owns |
| --- | --- |
| `factories` | What a factory is: its workflow, schedules, webhooks, benchmarks, saved views |
| `factory-runs` | Runs and everything recorded about one: status, attempts, journal, signals, approvals, artifacts, events, spans |
| `queues` | Where runs wait, and how many run at once |
| `hosts` | Workers, their heartbeats and their worker queues |
| `agents` | Agent providers, their sign-ins and what is left of their limits, sessions and transcripts |
| `rubrics` | How work is scored |
| `annotations` | What people said about runs, and the settings of review pages |
| `bandit-arms` | Variants of a factory's settings, and which to try next, by how each did and what is left of its agents' limits |
| `spend` | What was spent, whether a run may make another paid call, and what one good piece of work cost |
| `audit` | Alerts, and the log of what operators did |
| `auth` | Service accounts |

### In the application layer

`packages/application/src` is sorted by what is asked of the control plane:

| Folder | Holds |
| --- | --- |
| `features/<area>/` | The operations of one area: `contract.ts` says what each takes and answers, and `use-cases.ts` does it |
| `workflows/` | What several operations share, and changes that span several domains |
| `platform/` | What all of it stands on: the database, the settings, events, and the shape of a contract and a use case |

The files beside them put these together: `contracts.ts` and `use-cases.ts` list all areas, `deps.ts` builds every service over one database, and `index.ts`, `schemas.ts`, `catalog.ts` and `worker.ts` are what other packages may import.

Imports go one way: from `features` to `workflows` to `platform`. A feature never imports another (`factorify/feature-boundaries`). Only `platform/use-case.ts` looks the other way: it lists the types of all services a use case can ask for. Tests sit beside what they test, and may import a feature.

`workflows/` has nothing to do with the workflows of your factories, which live in `verticals/`:

| In `workflows/` | Does |
| --- | --- |
| `queues-andon.ts`, `propose-topics.ts`, `child-spawn.ts` | Queueing runs, and ending an attempt |
| `dispatch.ts`, `claim-rules.ts`, `queue-limit.ts` | Giving runs to workers |
| `run-workflow/` | What a worker reports about a run that it holds |
| `workflow-engine.ts` | Sending a run back to a step |
| `plugins.ts`, `plugin-files.ts`, `arm-agents.ts` | Loading verticals, and checking what they declare |
| `gepa.ts` | Proposals for better instructions |
| `supervision/` | When the supervisor of a factory is started, and what it may do while it holds its run |
| `notify.ts` | Telling people of something: the list, the open pages and the email |
| `diagnosis/` | Why a run or the whole system does not go on |
| `maintenance.ts`, `local-files.ts`, `backup.ts` | What the control plane does by itself |
| `artifacts.ts`, `run-files.ts` | Files of runs |
| `configured-queues.ts` | The queues that the settings file names |
| `import/` | Taking in another control plane |
| `worker-runtime.ts` | The rules a worker follows for retries, leases and folders |

### In the workbench

`apps/workbench/src` is sorted by what a person does there:

| Folder | Holds |
| --- | --- |
| `app/` | The app itself: its frame, its navigation, the event stream, and `services.ts`, which puts the layers of all queries together |
| `features/<area>/` | The pages of one area (`<name>-page.ts`), its `components/`, and `queries.ts`: what it reads from the control plane and what it can ask of it |
| `components/ui/`, `components/shared/` | Building blocks, and parts of a page that several features use |
| `lib/` | Functions, types, routes, the API client, and the queries that belong to no single feature |

Imports go one way: from `app` to `features` to `components` and `lib`. A feature may import the `queries.ts` of another and nothing else of it (`factorify/feature-boundaries`). What only one feature uses lives in that feature. Tests sit beside what they test, and may import another feature.

## One operation, every surface

A use case is a contract (its name, input, output, who may call it, whether it changes, removes or spends anything, its HTTP route and what a caller has to know) and a function. The contracts are the *catalog*, which is safe to load in a browser. From it come the HTTP routes, the MCP tools, `factorify cp <name>`, the typed client the workbench and CLI use, and the [API reference](WORKER-API.md). Adding an operation means adding one use case, and nothing about it is written anywhere else.

The contract declares the answer as well as the input. The type of what the function returns has to fit it, only declared fields leave the control plane, and an answer that is not as declared fails with an error that names the operation and the field. Clients call `ask` with a contract, and get its answer decoded and typed.

A use case names the services it needs with `Pick<ControlPlaneDeps, ...>`, so a test calls its `run` with real services on an in-memory database and no server.

## Agent providers

A provider runs turns with one agent: Claude Code, Codex, pi, Antigravity, Cursor, Kiro, OpenCode, T3 Code (which runs the agents set up in it), or any service with OpenAI's chat completions API. All keep the contract in `packages/providers/core/src/contract.ts`:

- **`runTurn`** starts, continues or forks a conversation. It hands on what the agent says and does as one kind of event, and answers with the text, the tokens used and the cost, or fails with a `TurnFailure` that says why and whether another try may help. Interrupting it ends the agent and every program it started. A tool or a command is told of when it starts and again when it has ended, both times with `callEvent`: what was asked, and what came of it.
- **`signIn`** says whether the agent is signed in, and how to do so.
- **`models`** lists what an instance offers, as the program or service itself says, without a turn. Settings belong to a model: each has its own list of descriptors, a choice or a switch. One of them may have the role `reasoning`, which a turn's `reasoning` sets, because agents name that differently.
- **`limits`** says what is left of the limits of a subscription, such as a weekly one, and when each starts again. Only a program that tells this by itself has it, today those of Claude Code, Codex and Antigravity: asking is never a turn and never costs anything. With a key there are none.
- **`tools`** of a turn are functions the agent may call. A program is lent them by a small MCP server on 127.0.0.1 with a token of its own, which ends with the turn (`tool-server.ts`). A provider without the capability refuses such a turn.
- **`isPresent`** says whether its program is on this machine, and **`capabilities`** what it can do. Callers check these, never a provider's id.

A row of `provider_credentials` is an *instance*: a provider's protocol with a sign-in or key, home and address of its own. In its home, `~` is the home of whoever runs the worker. A step names an instance. The worker finds its provider by the protocol, and tells the control plane which models each instance on its machine offers and what is left of its limits. The control plane serves these with the provider, as `offered` and `remaining`.

A turn is checked against its own model before its prompt is sent, and a setting that does not fit fails it with the ones that would. Nothing is rounded or dropped. A model that is not listed runs without settings. With settings it needs the provider's `fallbackOptions`, which a provider has only when its agent or service takes the same values for every model or refuses a wrong one itself. An option can never add arguments, set a variable or change what an agent may do without asking: only what a descriptor offers is accepted, and providers offer no such setting.

### Adding one

1. Make `packages/providers/<name>` with an `info.ts` (its id, name, protocol and default model, as plain data) and an `index.ts`. The id and protocol are stored, so they never change.
   - A program started once per turn: pass its command, how to read a line of its output and how it signs in to `cliProvider` (`provider-core/node`). One that is talked to while its turn runs, as pi is in its RPC mode, has `hear` in place of `readLine`: it reads a line, may answer it, and says when the turn is over.
   - A program that speaks the [Agent Client Protocol](https://agentclientprotocol.com): pass its command to `acpProvider` (`provider-acp`), with the `safeguards` that keep it from acting unasked. Its models and settings come from its sessions.
   - A program with a protocol or an SDK of its own: pass `converse`, which runs a turn, and `listModels` to `programProvider` (`provider-core/node`). `packages/providers/claude` runs its program through its vendor's SDK. `packages/providers/codex` talks to `codex app-server` in the types that Codex makes of its own protocol: after a Codex update, run `pnpm --filter @factorify/provider-codex generate:protocol` and fix what no longer compiles.
   - Anything else: write an `AgentProvider`. `packages/providers/openai-compat` calls a service, and `packages/providers/t3` a server on the worker's machine.
2. Name each setting's real flag or field in `turn`, and list the models with `listModels`. If the program tells what is left of a subscription without a turn, read that with `limits`. Check them against the program's `--help` or its current documentation, and leave out what you cannot confirm.
3. Call `describeProvider` (`provider-testing`) from its test with a recording of what the real agent prints. It checks everything above, including that no secret of the machine reaches the agent. Tests start no real agent and use no network: `provider-testing/src/no-agents.ts` runs before every test file and leaves only the programs it names on `PATH`, with an empty home.
4. Add it to `packages/providers/registry`: to `catalog.ts` its info and what a person can set for it (an API key, another settings folder), and itself to `index.ts`. The types and `index.test.ts` hold these together.

## The database

SQLite through `drizzle-orm/node-sqlite`, in WAL mode, written by the control plane alone, each commit through to the disk. Each table is declared once, in its owner's `schema.ts`, and `packages/application/src/platform/db/schema.ts` gathers them. `migrations.ts` creates and upgrades the live tables; `drizzle-parity.test.ts` holds the two equal. Raise its `SCHEMA_VERSION` with every migration: an older version then refuses to open the database, so [going back after an update](#going-back-after-an-update) needs the copy from before it.

Only the domains hold queries. One that reads a table of another domain imports its definition from `/schema`, or writes the statement as Drizzle's `sql` text where the two would then depend on each other. Outside the domains `factorify/no-raw-sql` allows SQL in the files that `.oxlintrc.json` lists, and that list may only shrink: `migrations.ts`, and `sqlite.ts`, which opens the database and copies it for a backup.

A function that has to be part of a larger change takes the caller's handle and opens no transaction: SQLite allows one at a time. The application layer opens it, with `inTransaction` from `packages/runtime`, which holds nothing of SQL but `begin`, `commit` and `rollback`.

## Workflows

A factory's work is a function written with `packages/sdk`, on `effect/workflow`. [Writing workflows](WORKFLOWS.md) shows how. The control plane and the workers load the same verticals, but need different things from them: the control plane reads each factory's settings and its workflow's name and version, and never calls the workflow. Only a worker does.

The engine in `packages/sdk` knows nothing about HTTP, SQLite or machines. It needs two things from whoever runs it (`journal.ts`):

- **A journal** (`RunJournal`): what the run has done so far. The worker's speaks to the control plane, and the one for tests keeps it in memory.
- **A host** (`StepHost`): room to do a step, and the tools for it: agents, commands, models that make media, and publishing files.

What a worker and the control plane say to each other is in `protocol.ts`, as schemas both sides import.

## A run

A worker is a process that connects out to the control plane and asks for work. Runs are started through the control plane, never by calling a worker.

1. Something queues a run: a person, an agent, a schedule, a webhook or a parent run. It keeps its factory's workflow name, version and settings as they were, with a hash of the settings.
2. A worker that has that version of the workflow, and room for it, claims the run under a lease and renews the lease while it works. A worker that has lost its lease can no longer change the run.
3. The worker reads what the run has finished and calls the workflow from the top. Each finished step answers at once with its saved result. Each new one is done, and its result, cost, score and file are saved in one transaction.
4. When every branch waits (for a person, a time, a signal or a child run), the worker lets the run go and takes other work. The answer puts the run back in its queue, and any worker with the workflow carries on from the journal.
5. When the next step needs something this worker does not have, the whole run goes back to the queue for a worker that does.
6. The run ends once, with what the workflow returned or why it failed. Finished files are kept with their hash, and working files are deleted once nothing has touched them for a week.

A crash repeats at most the steps that were under way. To spread one run's work over several machines at once, a workflow starts child runs.

Update the workers when you update the control plane. A worker that is so old that it cannot read an answer says so, takes no more runs, finishes those it has and ends. The run whose journal or claim it could not read goes back to its queue and loses no try.

Status changes go through one state machine (`run-state-machine.ts`). The rules for runs, leases and signals, modelled on Temporal's, and the [rules for workflows](tx/design/typed-workflow-invariants.md) are in [docs/tx](tx/index.md).

## The journal

`workflow_journal` holds one row for each named thing a workflow did: a step, an eval, a review, a timer, a signal or a child run. Only the control plane writes it, and the first result saved for a name is the one that counts.

Starts and finishes share one counter per run. Going back to a step forgets it and everything that started after it finished, because only those can have used its result. Forgotten rows are kept for history.

A step that is still under way can keep *notes*, which are rows of their own named `<step>##<key>`. `generate` notes a paid job as soon as the provider has it, with its cost, so a crash cannot lose either. When the real cost comes later than the estimate, a second note holds the difference, which may be below zero. Notes are not progress: they do not renew a step's retries, and a run cannot go back to one.

## Supervising

The [supervisor](WORKFLOWS.md#a-supervisor) of a factory is a run too, a *launch*, of the built-in workflow in `packages/supervisor`. The control plane's sweep queues one when it is due and something is new. Each look is a step, and between two looks the launch sleeps on a timer like any other run. Each launch goes on with the conversation of the one before it.

Its agent acts through tools that the worker carries out (`packages/worker/src/supervision`):

- **On the factory**, by asking the control plane. The control plane answers only the worker that holds the launch, only for that factory, and nothing once a person has ended it. It counts the changes, and after one it refuses a start until a run made again came out well (`workflows/supervision/held.ts`). That run is not given to a worker process that was there with the code from before (`trialsOfChanges`), whether or not the factory is stopped.
- **On the code**, in its folder. Changed code is first loaded in a process of its own. When it says the same as data, which is what the control plane goes by, the worker imports it afresh, and the runs it takes up from then on are carried out with it.

Only a worker with the factory's code can carry out its launches. It does so in a second worker beside the main one, so that a supervisor never takes the place of the work it looks after.

## Reviewing

`runs.review` answers with all that a person needs to judge a run: its files as it stands now, what each step made, the review that waits, and what was said before (`ReviewSubject` in the SDK's `protocol.ts`). The workbench gives that to a *review page*, a component that answers with the reviewer's decision. The standard page and the pieces it is made of are in `packages/sdk/src/review`, so a vertical with [a page of its own](WORKFLOWS.md#a-review-page-of-your-own) needs nothing else of ours.

The workbench is built with the pages of the verticals in its checkout, each in a file that is loaded when it is first needed (`features/review/review-pages.ts`). It shows the page that the review names, else the one named after the factory, else the standard one, which also steps in for a page that fails.

Whatever page it comes from, an answer is one row of `annotations`, with the page's own fields as JSON. It is written together with what it does to the run.

A *comparison* (`run_comparisons`) puts two runs side by side. The control plane draws which is A, and until there is an answer it sends nothing that names a run, an arm or a file: even the films have addresses of the comparison's own. The answer is one annotation on each run and changes neither of them. What becomes of them is decided afterwards, through their reviews.

## Files

Finished files go to a Cloudflare R2 bucket, or to a folder the control plane and its workers share. A file in that folder is whole and written through to the disk before the journal names it. With `move_local_files_to_r2` the control plane moves the files of closed runs from that folder to R2 (`local-files.ts`). The journal keeps their old `file://` addresses, so whoever reads one asks the control plane where the file is now. Database backups go to R2 when it is set up.

## Two control planes into one

Whoever runs two control planes can go on with one. `factorify import` brings the work of the other into the database and the files folder of the one that stays:

1. On both machines, stop the control plane and its workers. An installed one stops with `systemctl --user stop factorify-control-plane.service`, or on a Mac with `launchctl bootout gui/$(id -u)/com.factorify.control-plane`.

2. On the machine that stays, copy the database and the files folder of the other. Unless its settings say otherwise, both are in `~/.local/state/factorify`. The `*` matters: after a crash, the last writes are in a second file.

   ```sh
   mkdir other
   rsync -a 'other-machine:.local/state/factorify/factorify.db*' other-machine:.local/state/factorify/artifacts other/
   ```

   If the other keeps files in a bucket of its own, bring those too, as this control plane cannot reach them there. Under `runs/` they lie as in the files folder. With [rclone](https://developers.cloudflare.com/r2/examples/rclone/), for instance:

   ```sh
   rclone copy r2:other-bucket/runs other/artifacts
   ```

3. See what it would take and what is in the way. This changes nothing. Then do it, and start the control plane again:

   ```sh
   pnpm factorify import other/factorify.db --files other/artifacts
   pnpm factorify import other/factorify.db --files other/artifacts --yes
   ```

   Start it with `systemctl --user start factorify-control-plane.service`, or on a Mac with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.factorify.control-plane.plist`.

4. Set up sign-ins, API keys and access tokens here, put the other's verticals in `verticals/`, and give its workers the address of this control plane. Schedules and webhooks arrive paused.

The import is all or nothing. It keeps a copy of the database in `backups/` beside it first, and it never writes to what it takes from. Where both have a factory, rubric, queue or the like of one name, the one here stays and the answer names those that differ. An arm that both have gets the trials of both, and the runs that were made with it there name the one here. A run that was under way goes on from its last finished step. When its worker was killed, the import takes nothing until the lease of that run has ended, and says when that is. A second import takes only what the first did not. With R2 set up, a copy of the database with all that came in goes there a minute after the control plane starts again. `import/tables.ts` says what becomes of each table.

If it went wrong, stop the control plane and its workers, so that none goes on with a run that the older database gives out again. Then put the copy from `backups/` in the place of the database, and remove the database's `-wal` and `-shm` files.

## Updating

`pnpm factorify update` brings a machine to the newest version, and says how to go back. `--check` only says what is behind, and `--all` does it on every machine that `config.toml` lists. When something fails before the restart, everything is put back as it was. Only when the control plane went down meanwhile and changed the tables with the newer version, the checkout stays at that one, and the update says how to go on or back. When the machine itself goes down meanwhile, run it again: it finishes what was begun. If the command does not start then, run `corepack pnpm install --frozen-lockfile` first.

Before it restarts anything, it has the new version load the verticals in every folder that the services of this checkout take them from: `verticals/`, or what `FACTORIFY_VERTICALS_DIR` says in their settings. When one of them lost something, the update refuses.

A version that does not have the command yet needs `git pull --ff-only && corepack pnpm install --frozen-lockfile` first. Note its commit before that (`git rev-parse HEAD`), for `--to`.

## Going back after an update

`factorify update --to <commit>` takes the code back, and keeps the database as it is. That is enough unless the newer version has changed the tables. The older version then refuses to open the database, so the command says so and changes nothing.

Before it restarts a control plane, `factorify update` copies the database and prints where the copy is: in `backups/` beside the database, or under `backups/sqlite/` in your bucket when R2 is set up. On the disk the newest 24 copies are kept. In the bucket the newest 3 stay, and this one counts: download it before three more are made if you may need it, or [keep more](SETTINGS.md#database-backups). When the newer version changes the tables, it makes a copy before it touches the code too, for a control plane that goes down meanwhile and comes back as the new version. The database of a control plane that does not answer, or that is stopped when the tables change, it copies itself, always to `backups/` beside it. To go back with that copy:

1. Stop the control plane and its workers: `systemctl --user stop factorify-control-plane.service factorify-worker.service`, or on a Mac `launchctl bootout gui/$(id -u)/com.factorify.control-plane`, and the same for `com.factorify.worker`.
2. Put the copy in the place of the database, which is here unless your settings say otherwise, and remove the two files that belong to the old one. Whatever was done since the copy is lost, and what those steps made is made, and paid for, again. So keep the old database until you are sure:

   ```sh
   cd ~/.local/state/factorify
   mkdir replaced && mv factorify.db* replaced/
   cp backups/factorify-<time of the update>.db factorify.db
   ```

3. Take the code back: `pnpm factorify update --to <commit>`.
4. Start the control plane and then its workers: `systemctl --user start` with the same names, or on a Mac `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.factorify.control-plane.plist`, and the same for the worker.
