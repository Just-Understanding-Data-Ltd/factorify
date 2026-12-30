# Settings and access

The control plane writes its settings to `~/.config/factorify/config.toml` the first time it starts, and keeps its data in `~/.local/state/factorify`. `pnpm factorify:local` and `pnpm dev` read the same settings, but keep their data in the checkout, in `.factorify/`. A [worktree](../AGENTS.md#working-in-parallel) has settings of its own there too. [`config.toml.example`](../config.toml.example) lists every setting.

A change counts after a restart. A setting that nothing reads, or a value that cannot be used, does not stop the control plane: its log and the dashboard say which line is wrong, and what counts instead. Only the name of a table that cannot be read, such as `[spend` without its bracket, keeps it from starting.

A queue under `[[queues]]` that does not exist yet is made at the start. One that exists keeps the limits it has, so change those with `pnpm factorify cp queues.create`, which writes the file too.

## Environment variables

| Variable | Used by | What it does |
| --- | --- | --- |
| `FACTORIFY_BIND_HOST`, `FACTORIFY_PORT` | control plane | Where it listens. Default `127.0.0.1:4310`. `pnpm factorify:local` sets its own |
| `FACTORIFY_ALLOWED_HOSTS` | control plane | Extra host names it answers to, separated by commas, such as the name of [a proxy in front of it](#behind-a-proxy) |
| `FACTORIFY_SQLITE_PATH` | control plane | Where the database is. Default `~/.local/state/factorify/factorify.db`. `pnpm factorify:local` sets its own |
| `FACTORIFY_CONFIG_PATH` | both | Where `config.toml` is. A worker looks there for the file with its token |
| `FACTORIFY_OPERATOR_TOKEN` | control plane and the CLI | Asked of operators and the workbench. Required beyond `127.0.0.1` |
| `FACTORIFY_WORKER_TOKEN` | both, and the CLI | Shared token for worker calls |
| `FACTORIFY_SECRETS_KEY` | control plane | The key that encrypts saved provider keys and webhook secrets, as 64 hex characters. Default: the file `~/.config/factorify/secrets.key`, made at the first start. With another key, what is already saved cannot be read |
| `FACTORIFY_WEBHOOK_PRIVATE_ADDRESSES` | control plane | `1` lets an [outbound webhook](WORKFLOWS.md#telling-another-system) lead to this machine or a private network, for a receiver beside the control plane. Without it such an address is refused, when the webhook is set up and at every delivery |
| `FACTORIFY_URL` | CLI | The control plane to talk to. `factorify worker start` and `factorify install worker` take it too, before `FACTORIFY_CONTROL_PLANE_URL` |
| `FACTORIFY_CONTROL_PLANE_URL` | worker | The control plane to work for, when `FACTORIFY_URL` is not set. Default `http://127.0.0.1:4310`. The CLI goes by it too |
| `FACTORIFY_ARTIFACTS_ROOT` | both | Where finished files go without R2. The control plane's default is `artifacts` beside its database. Set it on a worker only when both share that folder |
| `FACTORIFY_VERTICALS_DIR` | both, and the workbench's build | Where your factories and their review pages live. Default `verticals`. `factorify install` and `factorify update` build the workbench with the folder of the control plane's service |
| `FACTORIFY_QUEUES` | worker | [How much of each kind of work](#worker-queues) it does at once |
| `FACTORIFY_WORKER_NAME` | worker | Tells two workers on one machine apart. It is part of the worker's id. A second worker with the name of one that runs does not start |
| `FACTORIFY_WORKER_ID` | worker | The worker's whole id, for a machine whose name may change |
| `FACTORIFY_HOST_SLUG` | worker | The machine's name, shown for the worker and part of its id. Default: the host name |
| `FACTORIFY_BLOCKED_MS` | worker | How long the code of a workflow may block `factorify worker start` before the process ends itself, so that its service manager starts it again. Its runs went to others long before. Default 600000, ten minutes |
| `FACTORIFY_MACHINE_DIR` | worker and CLI | The folder through which [the workers of one machine](#several-workers-on-one-machine) share its GPU and memory. Default `~/.local/state/factorify/machine`, or `factorify/machine` in `XDG_STATE_HOME` |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | both | Finished files and database backups |
| `ELEVENLABS_API_KEY` | worker | Lets it make speech, sound effects and music |
| `RESEND_API_KEY` | control plane | Emails alerts, once both `[alerts]` addresses are set |

## Tokens

- `FACTORIFY_OPERATOR_TOKEN` is for people and the CLI, and `FACTORIFY_WORKER_TOKEN` for workers. Without them the control plane listens on `127.0.0.1` only, and refuses to start on another address or with `FACTORIFY_ALLOWED_HOSTS`.
- A browser asks you to sign in: any user name, with the operator token as the password.
- Give each person, script or worker its own token instead of sharing those two: `pnpm factorify cp serviceAccounts.create --name ci --role operator` (or `--role worker`). It is shown once, and `serviceAccounts.revoke` ends it.
- Save provider keys on the workbench's Providers page, where they are encrypted at rest. An agent never uses a key that happens to be in the machine's environment, and is not given Factorify's own tokens and keys. The worker's other variables do reach it. Do not put secrets in `config.toml`.

### Behind a proxy

The control plane refuses a change that a browser sends from a page other than its own workbench. Over https nothing has to be set up for this. Over plain http, at any name other than `localhost`, let the proxy pass on the `Host` header as it is, or add the name in your browser's address bar to `FACTORIFY_ALLOWED_HOSTS`. Otherwise the workbench opens, but every change is refused, with a message that names both addresses.

## Worker queues

A worker queue says how much of one kind of work a worker does at once, and what that work uses up. This is one heavy GPU job, four agents and three renders:

```sh
FACTORIFY_QUEUES="gpu:heavy=1@gpu:20gb,agent=4,render=3@general"
```

In a script that is `queues: { "gpu:heavy": { slots: 1, resource: "gpu", memoryGb: 20 }, agent: 4, render: { slots: 3, resource: "general" } }`. A step asks for a queue by its name, in `needs`.

- **Slots**, the number after `=`, are the most tasks that ever run at once.
- **The resource**, after `@`, is what the tasks use up: `gpu`, `general` (this machine's processor and memory) or `provider` (a rate limit elsewhere, as for agents and media APIs). Without one, a name that starts with `gpu` is `gpu`, one that starts with `agent` or `media:` is `provider`, and any other is `general`.
- **The memory**, after `:`, is what one task takes of the GPU's own memory, or of the machine's for any other queue and where the GPU shares it, as on a Mac. It is optional.
- **All slots together** are the most runs that a worker holds at once. A run counts also while its step only waits for room in a queue.

Without `FACTORIFY_QUEUES` a worker has `gpu:heavy=1`, `gpu:light=2`, `render=3` and `agent-bridge=4`, which is another name for `agent`.

All agents share the queue `agent`. One can have a queue of its own, named after its provider instance, such as `agent:claude=1`, and then takes no slot of `agent`. While that instance is turned off, or its program is not on this machine, the worker does not offer it.

### How a worker fills the machine

Every 15 seconds the worker looks at the machine, and decides for each resource whether one more task fits. All queues that use the GPU share it, as all `general` ones share the processor. Each provider's rate limit is one queue's own.

- **It starts low**: one task on the GPU, two for the processor. While a reading shows room, one more may start. On the GPU a reading counts only when it was taken at least ten seconds after the last task there started, because a model takes a while to load. An agent or media queue starts with all its slots.
- **The longest wait goes first.** When that task does not fit, a smaller one behind it may go, but after five minutes none may any more.
- **A run goes on with the room it has.** When its next step needs the same queues, that one starts at once, whoever waits. After an hour of this the others have their turn.
- **Memory is counted** where tasks say what they take: together they stay within 95% of the GPU's own memory, or within the machine's memory less what it keeps free (a quarter, at most 32 GB). Where a task on the GPU does not say, another joins only while less than 60% of the GPU's memory is used. A task that is larger than all there is runs alone.
- **When a resource is full**, at most half as many tasks may run on it for the next minute. What runs is never stopped, and one task may always run when its resource runs nothing else.

The GPU's load is read on macOS, from an NVIDIA GPU, and from an AMD GPU on Linux. Where it cannot be read, as for an Intel GPU on Linux, the GPU's tasks run one after the other. A machine with several GPUs is planned for as if it had one, with the load of the busiest and the memory of the smallest.

### Several workers on one machine

They share its GPU and its memory, and wait for them in one line, whatever control planes they work for. There is nothing to set up: each keeps a small file in `~/.local/state/factorify/machine` that says what it runs and what waits.

- **A GPU queue** that several of them have, by the same name, is one queue. With `gpu:heavy=1` on each there is one heavy task at a time. If the numbers differ, a worker goes by the largest of its own and those of the workers whose tasks run in the queue at that moment. Give work that must never run at the same time the same queue, whichever worker does it.
- **How many `general` tasks** run at once stays each worker's own.
- **A worker that was killed or hangs** no longer counts after a minute at most.

Workers of different users, in different containers or with another `XDG_STATE_HOME` do not see each other. If several machines share your home folder, set `FACTORIFY_MACHINE_DIR` to a folder that each has for itself.

In `~/.local/state/factorify/owed-spend` a worker keeps what its steps have spent and the control plane has not heard of, and tells it when it starts again. So keep `~/.local/state` when a worker runs in a container that is made anew.

### Your own work on the GPU

```sh
pnpm factorify with-gpu --memory 20gb -- ./train.sh --epochs 3
```

The command waits for its turn as a step does, and every worker on this machine counts it until it ends. You get its exit code. Stopping `with-gpu` stops everything the command started.

- `--queue` is the queue whose slot it takes, `gpu:heavy` when you name none. If your workers call theirs something else, name it, or the command may start beside a step that is still loading its model.
- `--memory` is what it takes of the GPU's memory. Without it, others go by what the machine's readings show.

Inside a step that has the GPU, or inside another `with-gpu`, the command starts at once, so a script can use it wherever it runs. The exception is an agent that runs through T3 Code: it cannot be told that its step has the GPU, and would wait for that step. Let the step run such a command itself, with `command`.

## Run queues that find their own limit

A run queue is where runs wait on the control plane. Without this, a queue takes up to its `max_concurrency` runs at once. Turned on, each queue finds how many it can take, as TCP finds how fast it can send:

```toml
[adaptive_queues]
enabled = true
grow_after_runs = 3
shrink_factor = 0.5
cooldown_sec = 60
slow_step_factor = 0
```

- **It grows** by one with every good run while the queue is full, starting at one. Once something has been too much, it takes `grow_after_runs` good runs. It never passes `max_concurrency`.
- **It shrinks** to `shrink_factor` of what it was when a run fails because of a rate limit, an overloaded or unreachable service, a timeout or a lack of memory. A bad answer, a low score, a spend limit or a cancellation does not shrink it.
- **It then stays** where it is for `cooldown_sec`.

`slow_step_factor = 3` also shrinks a queue when a run's steps took three times as long as they usually do for that factory and arm. Use it only for factories whose steps always take about as long: where some films are short and others long, the long ones would keep the limit low.

The dashboard shows each queue's limit and what last lowered it.

## Making the limits of your agents last

A subscription to Claude Code, Codex or Antigravity has limits, such as a weekly one. When the [arms](WORKFLOWS.md#a-whole-factory) of a factory use different agents, Factorify can spread the runs over them so that no agent has used up its week by Wednesday. Turn this on with the switch on the workbench's Bandits page, or in `config.toml`:

```toml
[provider_pacing]
enabled = true
reserve_floor_pct = 5           # the part of each limit that is kept back, in percent, for every provider
max_boost_multiplier = 1.8      # the most that the chance of an arm is multiplied by
min_throttle_multiplier = 0.25  # the least

[[providers]]                   # one block for each provider that differs
id = "claude"                   # as the Providers page shows it
reserve_floor_pct = 20          # its own reserve, from 0 to 95
stop_at_reserve = false         # true: nobody uses that reserve
```

- **The numbers come by themselves.** Workers ask the agents on their machine what is left, every ten minutes, which costs nothing. An agent that uses a key has no limits. When no worker has told of an agent for an hour, its arms are chosen as without pacing.
- **How an arm does still counts.** Its chance is multiplied by what is left of the limit for each part of the time that is left: with half of the week to come, three quarters left gives about 1.5, and a quarter about 0.4.
- **The scarcest limit counts**, of all the agents and models that the arm uses. A short limit, such as one of five hours, can only hold an arm back.
- **Each provider can have its own reserve.** A provider that you add on the Providers page or with `providers.create` gets its `[[providers]]` block by itself, with the reserve commented out: it goes by the one in `[provider_pacing]` until you set it. Set it in the file, which counts after a restart, or at once on the Providers page or with `pnpm factorify cp providers.update --providerId claude --reserveFloorPct 20`, which write it to the file. A block for a provider that does not exist is named in the log and on the dashboard.
- **An arm is left out** once `reserve_floor_pct` or less is left of such a limit, as long as another arm can be chosen. A queue never stops for it.
- **Agents with fallbacks hand over early.** Once `reserve_floor_pct` or less is left of a limit that an agent's model uses, a step asks the first [fallback](WORKFLOWS.md#when-a-model-has-no-room-left) with room above its own reserve instead, without starting the first one. When every fallback is down to its reserve too, the first one is still asked.
- **A reserve can be kept for good.** With `stop_at_reserve = true` in its block, a provider is not asked at all once only its reserve is left, also by an arm that a run names. A step asks a fallback that may be asked, or else its run waits: it looks again every half hour, uses up none of its tries, and its page says what it waits for. Use it where something else needs the rest of the subscription, such as a second Factorify. What is left is asked every ten minutes, so work that is under way may still use a little of it. When no worker has told of it for an hour, nothing is held back.
- **An arm that a push, a schedule, a webhook or a run names** is never changed.

The Bandits page shows what is left of each limit, when it starts again and what pacing does about it.

Two workers that are signed in to different accounts under the same provider overwrite each other's numbers. Give each account a provider of its own on the Providers page.

## Better instructions (GEPA)

An agent can read the runs that went wrong and write better instructions for one of a factory's agents. That costs money, so it takes two switches. The first is in `config.toml`:

```toml
[gepa]
enabled = true
provider = "claude"  # who proposes: the id of a provider instance
max_per_day = 3      # for all factories together, by UTC day
every_runs = 0       # 0 waits for you to ask; 20 also asks by itself after every 20 finished runs
```

The second is [`improve` on the factory](WORKFLOWS.md#better-instructions-by-themselves), which names the agents.

Then press **Propose** on the workbench's Bandits page, or run `pnpm factorify cp proposals.create --factoryId my-factory`. Any worker with that provider carries it out. The proposal becomes a candidate arm, and the page shows what went wrong and the instructions before and after. No run is given a candidate until you activate it, unless you name that arm when you push the run.

| Operation | What it does |
| --- | --- |
| `proposals.preview` | Shows what a proposal would be made from, or why it would be refused, without making one |
| `proposals.list`, `proposals.get` | Say what became of each proposal, and what was learnt from which runs |
| `proposals.cancel` | Stops one that is queued or running |
| `proposals.decide` | Activates or retires the candidate |

- **By itself.** `every_runs` counts the runs that ended since the last proposal. With `learnFrom` it counts those that got a number for a metric of the `reward` since then, and it waits until `minRuns` runs of the arm have all their metrics. A factory with `max_open_candidates` (2) undecided candidates gets no more by itself.
- **Never resumed.** When a proposal failed or was cancelled, ask for a new one, which counts towards `max_per_day`.
- **Out of the way.** Proposals show on the Bandits page and in `proposals.list`, and not in the lists of factories and runs.

## Database backups

With [R2 set up](#where-finished-files-go), the control plane copies its database there once a day and checks that the copy is sound. The latest 3 stay. To change that:

```toml
[backups]
every_hours = 24  # 1 to 168 (a week). 0 makes none by itself
keep_latest = 3   # how many copies stay in the bucket
```

One that fails is tried again after an hour. An old copy is deleted only once a new one is there. Do not set a lifecycle rule on the bucket for this: it goes by age, and would delete them all when backups stop.

The control plane deletes only copies that its own database says it made. Those made after the one that you went back to stay, until you delete them yourself.

`pnpm factorify backup-db` makes a copy now, and so does `factorify update` before it restarts the control plane. Both count towards the copies that stay, so keep more than 3 if you update often. Without R2 these are the only ones: they go to `backups/` beside the database, where the newest 24 stay, so they do not help when the disk fails.

To go back to a copy, follow the steps in [Going back after an update](ARCHITECTURE.md#going-back-after-an-update), without the one that changes the code. **The file `~/.config/factorify/secrets.key` is not in the copy**, so keep that somewhere safe as well. Without it, provider keys saved in the workbench have to be entered again, and webhooks made again.

## Where finished files go

They go through the control plane into its artifacts folder, each of up to `worker_upload_max_mb` (2048).

To keep them in Cloudflare R2 instead, give both the control plane and the workers all four of `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.

Files made before you set up R2, or by workers that share the folder, stay on the control plane's disk. To move them to R2 as well, and free the disk:

```toml
[storage]
move_local_files_to_r2 = true
local_files_max_age_days = 30
local_files_min_free_gb = 50
```

This takes the files of runs that ended over 30 days ago. While less than 50 GB is free it takes those of any run that has ended, oldest first, until there is room; `0` looks at age alone. A run that is not over keeps its files, and so do its parent and child runs.

Each file is uploaded, read back from R2 and compared before the local copy is deleted. It is still served at the same address. A command or an agent that opens a `file://` address by itself no longer finds it, so leave this off if your workflows do that.

Once moved, the copy in R2 is the only one:

- Do not set a lifecycle rule on the bucket that deletes `runs/`.
- Give each control plane a bucket of its own. Two that share one can overwrite each other's files.
- Keep the R2 settings and the bucket, also when you turn this off. Without them the control plane cannot serve the files.

A file that cannot be moved, such as one over 5 GiB, stays where it is, and an alert on the workbench says why. It is tried again a day later.

## The disk of a worker

Each run has a working folder on the machine of its worker, under the temporary folder of the system. Its steps share it. It is not where finished files are kept: what a step publishes goes to the control plane or to R2. A worker asks the control plane every five minutes which of these folders may go:

```toml
[storage]
run_folder_minutes_after_end = 1440
run_folder_minutes_while_waiting = 0
run_folder_idle_days = 7
worker_low_free_gb = 0
worker_min_free_gb = 0
```

- The folder of a run that is over goes `run_folder_minutes_after_end` minutes later. `0` leaves it to `run_folder_idle_days`.
- The folder of a run that waits for a person stays while it waits. Set `run_folder_minutes_while_waiting` only when the steps after the review make again, or fetch from the control plane, what they do not find: they then start in an empty folder, as they do on another machine.
- A folder goes only once every file its run published is in the artifacts folder or in R2, at the size that was recorded. When one is missing, the folder stays and an alert says so.
- A folder that nothing has touched for `run_folder_idle_days` goes whatever became of its run. Where several control planes have workers on one machine, the setting of each holds for its own runs: what another one left behind goes after a week.
- While the disk has less than `worker_low_free_gb` free, the folders of runs that are over go at once, the one that rested longest first, until there is that much. So do those of runs that wait, when `run_folder_minutes_while_waiting` is set.
- While it has less than `worker_min_free_gb` free, the worker takes no new run. Runs wait in their queues, and those it holds go on. It takes runs again by itself once there is room.

What else fills the disk of a worker is tidied by [the folders you name](#other-folders-of-a-worker), or by a step that keeps a [folder of the machine](WORKFLOWS.md#folders-of-the-machine) in the bucket and removes it once it is there.

People are told once a day when a worker is below one of the two limits, by email when `[alerts]` is set up. Set `worker_low_free_gb` well above `worker_min_free_gb`, so that the warning comes before work stops. The limits are for the disk that the working folders are on.

### Other folders of a worker

Downloads, caches and the output of tools fill a disk as well. Name such folders in `config.toml`, and every worker tidies them on its own machine each time it has asked about its run folders. Nothing has to be scheduled, and no workflow is needed:

```toml
[[tidy_folders]]
path = "~/data/downloads"   # from the root of the disk, or from the home folder of each worker with "~/"
older_than_hours = 24       # or older_than_days: what nothing has written to for so long goes

[[tidy_folders]]
path = "~/data/cache"
older_than_days = 1
prefix = ".partial-"        # only what begins with this, and hidden things only with a prefix like this one
depth = 2                   # what lies in the folders of path, as in cache/<group>/.partial-*

[[tidy_folders]]
path = "~/renders"
older_than_days = 30
how = "archive"             # keep each folder in R2 first; "remove" by default
as = "renders/2026"         # under folders/renders/2026/<name of the folder>/; the last part of path by default
```

- **`path`** is the folder. On each worker it is looked for where it leads there, and a worker that does not have it does nothing.
- **`older_than_hours`** or **`older_than_days`**, one of the two, is a number above 0. The newest change anywhere in a folder counts, so one that is still written to stays whole.
- **`how`** is `"remove"`, which deletes, or `"archive"`, which keeps a folder [in the bucket](WORKFLOWS.md#folders-of-the-machine) first, reads every file back and compares it, and deletes only then. Files by themselves stay under `"archive"`, and so does everything on a worker without R2.
- **`as`** is the name in the bucket with `"archive"`: a folder goes to `folders/<as>/<its path in the tidied folder>/`.
- **`prefix`** names what is looked at: only what begins with it. Without one that begins with a dot, hidden things stay.
- **`depth`** is `1` for what lies directly in `path`, up to `3`. The folders on the way are never removed.

Whatever a rule says, these stay:

- **A folder with a file `KEEP` or `.keep` directly in it**, with all that is in it. The same goes for a checkout of a repository (`.git`) and for a folder that work is under way in (`.active` or `.running`). When the folder of a rule bears such a mark itself, nothing in it is looked at.
- **What cannot be read**, or does not say when it was written to. The worker's log says which.
- **What a link leads to.** A link by itself goes like a file, and a linked folder on the way is not looked into.

A rule does nothing, and the log of the worker says so once, where its `path` is the root of the disk, the home folder or a folder that holds it, fewer than three folders deep (`/data/x` is too near the root, `/data/x/old` is not), or in or around what Factorify keeps itself: the working folders of runs, `~/.config/factorify`, `~/.local/state/factorify` and a shared artifacts folder. That also holds for where a link in the path leads. A block that is written wrongly does nothing either: no value of it is replaced by another one, and the control plane's log and the dashboard name the line.

A pass that sends large folders to R2 can take hours. The next one starts only once it is over, and the folders of runs are cleared meanwhile as always.

To see what the rules would do before a worker carries them out, run this on the machine whose `config.toml` you edited. It reads that file, and changes nothing:

```sh
pnpm factorify tidy --dry-run   # what would go, what stays and why; --json for a script
pnpm factorify tidy             # tidy now, as a worker does
```

`config.get` and the dashboard do not show these folders, as they do not show `[[machines]]`.
