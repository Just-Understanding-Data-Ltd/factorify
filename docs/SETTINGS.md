# Settings and access

The control plane writes its settings to `~/.config/factorify/config.toml` the first time it starts, and keeps its data in `~/.local/state/factorify`. `pnpm factorify:local` and `pnpm dev` read the same settings, but keep their data in the checkout, in `.factorify/`. A [worktree](../AGENTS.md#working-in-parallel) has settings of its own there too. [`config.toml.example`](../config.toml.example) lists every setting.

The file is read when the control plane starts, so a change counts after a restart. A setting that nothing reads, or a value that cannot be used, never stops it: it says which line is wrong, and what counts instead, in its log, on the dashboard and in `GET /v1/config`. Only the name of a table that cannot be read, such as `[spend` without its bracket, keeps it from starting.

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
| `FACTORIFY_VERTICALS_DIR` | both | Where your factories live. Default `verticals` |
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
- Give each person, script or worker its own token instead of sharing those two: `pnpm factorify cp serviceAccounts.create --name ci --role operator` (or `--role worker`). It is shown once, and `serviceAccounts.revoke` stops it at once.
- Save provider keys on the workbench's Providers page, where they are encrypted at rest. An agent is never given a key that Factorify finds in the machine's environment. The exception is `ELEVENLABS_API_KEY`, which a worker reads from its environment to make sound. Do not put secrets in `config.toml`.

What a [supervisor](WORKFLOWS.md#a-supervisor) does to its factory goes through its worker, with the worker's token. The control plane takes it only from the worker that holds that supervisor's run, and only for the factory it looks after. The agent is never given the token.

### Behind a proxy

A browser adds your sign-in to every request to the control plane, also when a page of another site makes it. So the control plane refuses a change that did not come from its own workbench. Reading, the CLI, workers, MCP clients and webhook deliveries are not affected.

- **Over https** nothing has to be set up for this: the browser says itself where the request comes from.
- **Over plain http**, at any name other than `localhost`, the browser only says the address of its page. Let the proxy pass on the `Host` header as it is, or add the name in your browser's address bar to `FACTORIFY_ALLOWED_HOSTS`. Otherwise the workbench opens, but every change is refused, with a message that names both addresses.

## Worker queues

A worker queue says how much of one kind of work a worker does at once, and what that work uses up. This is one heavy GPU job, four agents and three renders:

```sh
FACTORIFY_QUEUES="gpu:heavy=1@gpu:20gb,agent=4,render=3@general"
```

In a script that is `queues: { "gpu:heavy": { slots: 1, resource: "gpu", memoryGb: 20 }, agent: 4, render: { slots: 3, resource: "general" } }`. A step asks for a queue by its name, in `needs`.

- **Slots**, the number after `=`, are the most tasks that ever run at once. The worker runs fewer while there is no room for more.
- **The resource**, after `@`, is what the tasks use up: `gpu`, `general` (this machine's processor and memory) or `provider` (a rate limit elsewhere, as for agents and media APIs). Without one, a name that starts with `gpu` is `gpu`, one that starts with `agent` or `media:` is `provider`, and any other is `general`.
- **The memory**, after `:`, is what one task takes of the GPU's own memory, or of the machine's for any other queue and where the GPU shares it, as on a Mac. It is optional.
- **All slots together** are the most runs that a worker holds at once. A run counts also while its step only waits for room in a queue, so when that keeps other runs from this worker, raise the numbers in `FACTORIFY_QUEUES`.

Without `FACTORIFY_QUEUES` a worker has `gpu:heavy=1`, `gpu:light=2`, `render=3` and `agent-bridge=4`, which is another name for `agent`.

All agents share the queue `agent`. One can have a queue of its own, named after its provider instance, such as `agent:claude=1`, and then takes no slot of `agent`. While that instance is turned off, or its program is not on this machine, the worker does not offer it.

### How a worker fills the machine

Every 15 seconds the worker looks at the machine, and decides for each resource, not for each queue, whether one more task fits. All queues that use the GPU share it, as all `general` ones share the processor. Each provider's rate limit is one queue's own.

- **It starts low**: one task on the GPU, two for the processor. While a reading shows room, one more may start, so that the next reading shows what that one did. On the GPU that counts anew from what runs now, and a reading counts only when it was taken at least ten seconds after the last task there started, because a model takes a while to load. An agent or media queue starts with all its slots.
- **The longest wait goes first.** When that task does not fit, a smaller one behind it may go. After five minutes no other takes its room any more, so its turn comes. This also holds for a run that waits on the control plane, when it is the first in line there, and for a step that needs several queues at once.
- **A run goes on with the room it has.** When its next step needs the same queues, that one starts at once, whoever waits, so that one run is finished before the next is begun. After an hour of this the others have their turn.
- **Memory is counted** where tasks say what they take: together they stay within 95% of the GPU's own memory, or within the machine's memory less what it keeps free (a quarter, at most 32 GB). Where a task on the GPU does not say, another joins only while less than 60% of the GPU's memory is used. A task that is larger than all there is runs alone.
- **When a resource is full**, at most half as many tasks may run on it for the next minute, over all its queues together. What runs is never stopped.
- **A queue never stops.** One task may always run when its resource runs nothing else, whatever was read.

The GPU's load is read on macOS, from an NVIDIA GPU, and from an AMD GPU on Linux. Where it cannot be read, as for an Intel GPU on Linux, the GPU's tasks run one after the other. A machine with several GPUs is planned for as if it had one, with the load of the busiest and the memory of the smallest.

### Several workers on one machine

They share its GPU and its memory, whatever control planes they work for. There is nothing to set up: each keeps a small file in `~/.local/state/factorify/machine` that says what it runs and what waits.

- **The GPU is one for them all.** A task starts on it when no worker runs anything there, or when there is room beside all that runs.
- **So is a GPU queue** that several of them have, by the same name. With `gpu:heavy=1` on each there is one heavy task at a time, also while the GPU looks idle because that one is still loading its model. If the numbers differ, a worker goes by the largest of its own and those of the workers whose tasks run in the queue at that moment. It never runs more tasks of its own than its own number. Give work that must never run at the same time the same queue, whichever worker does it.
- **So is the memory** that `gpu` and `general` tasks say they take. How many `general` tasks run at once stays each worker's own, because the processor's load shows them all.
- **They wait in one line.** A worker that frees the GPU leaves it to the task that has waited longest, whoever has it. The rule of five minutes holds for them all.
- **No worker holds up the others for long.** One that was killed or hangs no longer counts after a minute at most. When the folder cannot be used, a worker says so once and counts only its own tasks.

Workers of different users, in different containers or with another `XDG_STATE_HOME` do not see each other. If several machines share your home folder, set `FACTORIFY_MACHINE_DIR` to a folder that each has for itself.

Beside that folder, in `~/.local/state/factorify/owed-spend`, a worker keeps what its steps have spent and the control plane has not heard of. A worker that was killed tells it when it starts again, so keep `~/.local/state` when a worker runs in a container that is made anew.

### Your own work on the GPU

```sh
pnpm factorify with-gpu --memory 20gb -- ./train.sh --epochs 3
```

The command waits for its turn as a step does, and every worker on this machine counts it until it ends. You get its exit code. Stopping `with-gpu` stops everything the command started, and kills what is left after ten seconds.

- `--queue` is the queue whose slot it takes, `gpu:heavy` when you name none. If your workers call theirs something else, name it, or the command may start beside a step that is still loading its model.
- `--memory` is what it takes of the GPU's memory. Without it, others go by what the machine's readings show.

Inside a step that has the GPU, or inside another `with-gpu`, the command starts at once, so a script can use it wherever it runs. What is left of it is killed after four seconds there. The exception is an agent that runs through T3 Code: it cannot be told that its step has the GPU, and would wait for that step. Let the step run such a command itself, with `command`.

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
- **It shrinks** to `shrink_factor` of what it was when a run fails because of a rate limit, an overloaded or unreachable service, a timeout or a lack of memory. A bad answer, a low score, a spend limit or a cancellation does not shrink it, and neither does a run that fails because its child run did: the child has already counted.
- **It then stays** where it is for `cooldown_sec`. Runs that had started before it shrank do not shrink it again.
- **It does not count** such a failure as one of `andon_consecutive_failures` identical ones while the run will be tried again.

`slow_step_factor = 3` also shrinks a queue when a run's steps took three times as long as they usually do for that factory and arm. It needs five earlier runs that passed to compare with. Use it only for factories whose steps always take about as long: where some films are short and others long, the long ones would keep the limit low. It is `0`, which is off, unless you set it.

The dashboard shows each queue's limit and what last lowered it, and every change is an event, `queue_limit_changed`. When you turn it off, queues take their maximum again.

## Making the limits of your agents last

A subscription to Claude Code, Codex or Antigravity has limits, such as a weekly one, that start again after a while. When the [arms](WORKFLOWS.md#a-whole-factory) of a factory use different agents, Factorify can spread the runs over them so that no agent has used up its week by Wednesday, and none has much left at the end of it. Turn this on with the switch on the workbench's Bandits page, which counts from the next run on. Or do it in `config.toml`, followed by a restart:

```toml
[provider_pacing]
enabled = true
reserve_floor_pct = 5           # the part of each limit that is kept back, in percent
max_boost_multiplier = 1.8      # the most that the chance of an arm is multiplied by
min_throttle_multiplier = 0.25  # the least
```

- **The numbers come by themselves.** Workers ask the agents on their machine what is left, every ten minutes and when a provider changes. This is never a turn and costs nothing. An agent that uses a key has no limits, and nothing is guessed for one that cannot say.
- **How an arm does still counts.** Its chance is multiplied by what is left of the limit for each part of the time that is left: with half of the week to come, three quarters left gives about 1.5, and a quarter about 0.4. When it would last about as long as it should, nothing changes.
- **The scarcest limit counts**, of all the agents and models that the arm uses. A short limit, such as one of five hours, can only hold an arm back: it starts again soon, so plenty of it means little.
- **An arm is left out** once `reserve_floor_pct` or less is left of such a limit, as long as another arm can be chosen. When this is so for all of them, runs start as they would without pacing. A queue never stops for it.
- **There has to be a choice.** Pacing changes something only in a factory where some of the active arms use up a limit and others do not. The Bandits page says so when there is none.
- **An arm that is named is never changed**, by a schedule, a webhook, a push or a run.
- **Old numbers do not count.** When no worker has told of an agent for an hour, its arms are chosen as without pacing. A limit whose time has come is full again.

The Bandits page shows what is left of each limit, when it starts again and what pacing does about it. The manifest of each run says why it got its arm (`armSelectionReason`), and what pacing did (`armPacing`).

Two workers that are signed in to different accounts under the same provider overwrite each other's numbers. Give each account a provider of its own on the Providers page.

## Better instructions (GEPA)

Factorify can have an agent read the runs that went wrong and write better instructions for one of a factory's agents. It is off, and it costs money, so it takes two switches. The first is in `config.toml`, followed by a restart of the control plane:

```toml
[gepa]
enabled = true
provider = "claude"  # who proposes: the id of a provider instance
max_per_day = 3      # for all factories together, by UTC day
every_runs = 0       # 0 waits for you to ask; 20 also asks by itself after every 20 finished runs
```

The second is [`improve` on the factory](WORKFLOWS.md#better-instructions-by-themselves), which names the agents. It also says whether to learn from what judges and people said of the runs, or from what the runs earned.

Then press **Propose** on the workbench's Bandits page, or run `pnpm factorify cp proposals.create --factoryId my-factory`. The proposal is a run like any other, on its own queue `factorify-gepa`, so any worker with that provider carries it out. It becomes a candidate arm, and the page shows what went wrong and the instructions before and after. No run is given a candidate until you activate it, unless you name that arm when you push the run, to try it out.

| Operation | What it does |
| --- | --- |
| `proposals.preview` | Shows what a proposal would be made from, or why it would be refused, without making one |
| `proposals.list`, `proposals.get` | Say what became of each proposal, and what was learnt from which runs |
| `proposals.cancel` | Stops one that is queued or running |
| `proposals.decide` | Activates or retires the candidate |

- **One at a time.** A factory gets its next proposal once the last one has ended.
- **By itself.** `every_runs` counts the runs that ended since the last proposal. With `learnFrom` it counts those that got a number for a metric of the `reward` since then, and it waits until `minRuns` runs of the arm have all their metrics. A factory with `max_open_candidates` (2) undecided candidates gets no more by itself.
- **Never resumed.** A proposal that failed or was cancelled stays as it is. Ask for a new one, which counts towards `max_per_day`.
- **Waiting.** When no online worker can ask the provider, the proposal is queued, and the page says why it waits. A provider that is turned off is refused.
- **Out of the way.** Proposals show on the Bandits page and in `proposals.list`. They are not in the lists of factories and runs, the review queue or the dashboard's figures.

## Database backups

With [R2 set up](#where-finished-files-go), the control plane copies its database there once a day and checks that the copy is sound. The latest 3 stay. To change that:

```toml
[backups]
every_hours = 24  # 1 to 168 (a week). 0 makes none by itself
keep_latest = 3   # how many copies stay in the bucket
```

Restart the control plane after a change. The wait counts from the last copy that reached R2, so a restart does not put a backup off. One that fails is tried again after an hour. An old copy is deleted only once a new one is there, so when backups stop, the copies you have stay. Do not set a lifecycle rule on the bucket for this: it goes by age, and would delete them all.

It deletes only copies that its own database says it made. What another control plane put in the bucket stays, and so do copies made after the one that you went back to: delete those yourself when you no longer need them.

`pnpm factorify backup-db` makes a copy now, and so does `factorify update` before it restarts the control plane. Both count towards the copies that stay, so keep more than 3 if you update often. Without R2 these are the only ones: they go to `backups/` beside the database, where the newest 24 stay, so they do not help when the disk fails.

An older version kept up to 54 copies in R2. The first copy after the update deletes all but the newest `keep_latest`, so set that before if more are to stay.

To go back to a copy, follow the steps in [Going back after an update](ARCHITECTURE.md#going-back-after-an-update), without the one that changes the code. The file `~/.config/factorify/secrets.key` is not in the copy, so keep that somewhere safe as well. Without it, provider keys saved in the workbench have to be entered again, and webhooks made again.

## Where finished files go

They go through the control plane into its artifacts folder, each of up to `worker_upload_max_mb` (2048).

To keep them in Cloudflare R2 instead, give both the control plane and the workers `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. R2 stays off unless all four are set.

Files made before you set up R2, or by workers that share the folder, stay on the control plane's disk. To move them to R2 as well, and free the disk:

```toml
[storage]
move_local_files_to_r2 = true
local_files_max_age_days = 30
local_files_min_free_gb = 50
```

This takes the files of runs that ended over 30 days ago. While less than 50 GB is free it takes those of any run that has ended, oldest first, until there is room; `0` looks at age alone. A run that is not over keeps its files, and so do its parent and child runs.

Each file is uploaded, read back from R2 and compared. Only when the bytes are the same is the local copy deleted. The file is still served at the same address, and a run that you send back to an earlier step can still use it as a reference. A command or an agent that opens a `file://` address by itself no longer finds it, so leave this off if your workflows do that.

Once moved, the copy in R2 is the only one:

- Do not set a lifecycle rule on the bucket that deletes `runs/`.
- Give each control plane a bucket of its own. Two that share one keep their files under the same names, `runs/<run id>/...`, and can overwrite each other's.
- Keep the R2 settings and the bucket, also when you turn this off. Without them the control plane cannot serve the files, and answers with where they are.

A file that cannot be moved stays where it is, and an alert on the workbench says why: it is not what was recorded, R2 already has another file under its name, it is over 5 GiB, R2 refused it, or another run or record has the same name but for its case (`Post-1` and `post-1`), which a Mac keeps in one place. It is tried again a day later. Each pass that moved or left something is a `local_files_moved` event.
