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
| `FACTORIFY_URL` | CLI | The control plane to talk to. `factorify worker start` and `factorify install worker` take it too, before `FACTORIFY_CONTROL_PLANE_URL` |
| `FACTORIFY_CONTROL_PLANE_URL` | worker | The control plane to work for, when `FACTORIFY_URL` is not set. Default `http://127.0.0.1:4310`. The CLI goes by it too |
| `FACTORIFY_ARTIFACTS_ROOT` | both | Where finished files go without R2. The control plane's default is `artifacts` beside its database. Set it on a worker only when both share that folder |
| `FACTORIFY_VERTICALS_DIR` | both, and the workbench's build | Where your factories and their review pages live. Default `verticals`. `factorify install` and `factorify update` build the workbench with the folder of the control plane's service |
| `FACTORIFY_QUEUES` | worker | [How much of each kind of work](#worker-queues) it does at once |
| `FACTORIFY_WORKER_NAME` | worker | Tells two workers on one machine apart. It is part of the worker's id. A second worker with the name of one that runs does not start |
| `FACTORIFY_WORKER_ID` | worker | The worker's whole id, for a machine whose name may change |
| `FACTORIFY_HOST_SLUG` | worker | The machine's name, shown for the worker and part of its id. Default: the host name |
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

## Cleaning up the disks of machines

Each machine with a worker cleans up its own disk: the folders in which runs worked, once their runs are over, the folders that you list in `[[cleanup_paths]]`, and the git worktrees in `[[cleanup_worktrees]]` whose branches are merged. The control plane starts a clean-up of each machine every 6 hours, and sooner while space is low. With `remove = "when_asked"` they start only on the schedule and only say what they would remove, and when space is low on a machine an alert asks you to remove it with `pnpm factorify cp cleanups.start --host <host> --kind disk --apply true`. These are the defaults:

```toml
[cleanup]
remove = "always"            # "when_asked": only when you ask with --apply true. "never": only says what it would remove
every_hours = 6              # 1 to 168. 0 cleans up only when asked, or with "always" when space is low
min_free_gb = 50             # space is low below the smaller of these two; 0 never looks
min_free_pct = 10
target_free_gb = 100         # a clean-up because of low space goes on until the smaller of these is free
target_free_pct = 20
run_folders_unchanged_days = 7           # 1 to 365
run_folders_unchanged_days_when_low = 1  # from 0.25 (6 hours), while space is low
worktrees_every_hours = 24   # 1 to 720. 0 only when asked
low_space_every_minutes = 60 # while space stays low, at most this often
low_space_passes = 20        # and at most this many in a row, before the next waits for every_hours
plan_minutes = 15            # how long one may look before it plans with what it saw
entries_per_place = 1000000  # a place with more files and folders than this is kept without being looked at to the end
```

What the runs of another control plane left on the machine goes once nothing in it changed for `run_folders_unchanged_days`, also while space is low, since whether those runs are over cannot be asked. This is all apart from [`[storage]`](#where-finished-files-go), which moves the control plane's finished files to R2.

To let the contents of a folder of your own go too, name it and the machines it is on:

```toml
[[cleanup_paths]]
name = "render scratch"
root = "~/renders/tmp"
hosts = ["builder"]          # host names, or ["*"] for every machine
unit_depth = 1               # each entry of root is one place, which goes whole; 2 for each entry of those
names = ["job-*"]            # ["*"] unless given
unchanged_days = 3
unchanged_days_when_low = 1  # sooner while space is low; leave it out to wait as long as ever
keep_markers = [".pinned"]   # files that keep a place, besides KEEP
```

And for the worktrees of a repository:

```toml
[[cleanup_worktrees]]
repo = "~/src/app"
hosts = ["builder"]
merged_by = ["tip", "content"]    # "content" also finds a branch that was squashed into the default branch
inside = ["~/src/app-worktrees"]  # only worktrees in these folders, when given
```

`config.toml.example` lists the rest: `remote`, `default_branch`, `fetch`, `min_age_hours`, `unchanged_days` and `ignored_may_go`.

Every clean-up writes down what it will remove and why the rest stays before it removes anything. Then it removes in batches of up to 100, and looks at each place again just before. What it answers and keeps holds counts, bytes, reasons and at most three examples of each, never every path, so it stays small whatever the disk holds. See it with `pnpm factorify cp runs.entries --runId <runId>`.

These are never removed:

- Anything that is open, or is the working folder of a process. When the machine cannot list its open files, with `lsof` or from `/proc`, nothing is removed.
- A place that holds a file named `KEEP`, or one of the `keep_markers` of its rule, and every place below a root or a folder that holds one. A marker is never a place itself.
- What git tracks, or does not ignore, asked in the repository nearest to the place, and a place on another disk.
- A place that holds a git repository or a worktree of its own, however deep: whether all of it was pushed is not known.
- What a link leads to. Links are removed as links, and never followed.
- Anything outside the roots, and a root that is a link, a folder at the top of the disk, a system folder, a home folder or what is directly in one, a folder of keys, or a folder of Factorify's own or one that holds it. What lies in the root of another path goes by that path alone.
- The folder of a run that is not over, or whose parent or child runs are not.
- A worktree that git does not call clean, whose branch has commits that are not on the remote or is not merged, or that is locked or open. Git itself removes it, without `--force`, and no branch is ever deleted.

With `remove = "always"`, a path or a repository that is new is only planned with by the clean-ups that start by themselves, until one has looked with it, and an alert tells you where to see what it would remove. It removes from the next clean-up on. A clean-up whose plan or rule was refused has not looked with it, and an alert says so too. One clean-up at a time works on a machine.

A clean-up asks the control plane again before each batch. Once `remove` no longer lets it remove, it removes nothing more, and what a path or a repository that changed or went since it started planned stays. A machine whose clock is more than 10 minutes off the control plane's plans and removes nothing. A clean-up is never resumed: ask for a new one.

`factorify diagnose` warns of each machine on which space is low, and says when its last clean-up ended and what that freed.

| Operation | What it does |
| --- | --- |
| `cleanups.get` | The settings, and for each machine its free space, the clean-up under way and what the last ones came to |
| `cleanups.start` | Cleans up a machine now: `--host builder --kind disk`, or `--kind worktrees`. Without `--apply true` it only plans |
| `cleanups.setSettings` | Changes `[cleanup]` |
| `cleanups.putPath`, `cleanups.removePath` | Add, change or take out a `[[cleanup_paths]]` block, by its name |
| `cleanups.putWorktrees`, `cleanups.removeWorktrees` | The same for `[[cleanup_worktrees]]`, by its repository |

They write config.toml, and what they write counts at once. A value that config.toml would not take as it is, such as one beyond its range, is refused, and nothing is written.

The workbench's Disk clean-up page, under Settings, shows the same for each machine, plans a clean-up of one, and changes `[cleanup]`. It lists the folders and repositories, which you add in config.toml or with the operations above.
