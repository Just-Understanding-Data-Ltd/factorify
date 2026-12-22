# Settings and access

The control plane writes its settings to `~/.config/factorify/config.toml` the first time it starts, and keeps its data in `.factorify/local.db`. [`config.toml.example`](../config.toml.example) lists every setting.

## Environment variables

| Variable | Used by | What it does |
| --- | --- | --- |
| `FACTORIFY_BIND_HOST`, `FACTORIFY_PORT` | control plane | Where it listens. Default `127.0.0.1:4310` |
| `FACTORIFY_ALLOWED_HOSTS` | control plane | Extra host names it answers to, separated by commas |
| `FACTORIFY_SQLITE_PATH`, `FACTORIFY_CONFIG_PATH` | control plane | Where the database and settings live |
| `FACTORIFY_OPERATOR_TOKEN` | control plane and the CLI | Asked of operators and the workbench. Required beyond `127.0.0.1` |
| `FACTORIFY_WORKER_TOKEN` | both, and the CLI | Shared token for worker calls |
| `FACTORIFY_URL` | CLI | The control plane to talk to |
| `FACTORIFY_CONTROL_PLANE_URL` | worker | The control plane to work for. Default `http://127.0.0.1:4310` |
| `FACTORIFY_ARTIFACTS_ROOT` | both | Where finished files go without R2. The control plane's default is `artifacts` beside its database. Set it on a worker only when both share that folder |
| `FACTORIFY_VERTICALS_DIR` | both | Where your factories live. Default `verticals` |
| `FACTORIFY_LANES` | worker | How much of each kind of work it does at once |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | both | Finished files and database backups |
| `ELEVENLABS_API_KEY` | worker | Lets it make speech, sound effects and music |
| `RESEND_API_KEY` | control plane | Emails alerts, once both `[alerts]` addresses are set |

## Tokens

- `FACTORIFY_OPERATOR_TOKEN` is for people and the CLI, and `FACTORIFY_WORKER_TOKEN` for workers. Without them the control plane listens on `127.0.0.1` only, and refuses to start on another address or with `FACTORIFY_ALLOWED_HOSTS`.
- A browser asks you to sign in: any user name, with the operator token as the password.
- Give each person, script or worker its own token instead of sharing those two: `pnpm factorify cp serviceAccounts.create --name ci --role operator` (or `--role worker`). It is shown once, and `serviceAccounts.revoke` stops it at once.
- Save provider keys on the workbench's Providers page, where they are encrypted at rest. An agent is never given a key that Factorify finds in the machine's environment. The exception is `ELEVENLABS_API_KEY`, which a worker reads from its environment to make sound. Do not put secrets in `config.toml`.

## Lanes

`FACTORIFY_LANES="gpu:heavy=1,agent-bridge=4,render=3"` allows one heavy GPU job, four agents and three renders at once. The worker lowers a lane when memory, the processor or a provider's rate limit is full, and raises it again when there is room.

## Queues that find their own limit

Without this, a queue takes up to its `max_concurrency` runs at once. Turned on, each queue finds how many it can take, as TCP finds how fast it can send:

```toml
[adaptive_queues]
enabled = true
grow_after_runs = 3
shrink_factor = 0.5
cooldown_sec = 60
slow_step_factor = 3
```

- **It grows** by one with every good run while the queue is full, starting at one. Once something has been too much, it takes `grow_after_runs` good runs. It never passes `max_concurrency`.
- **It shrinks** to `shrink_factor` of what it was when a run fails because of a rate limit, an overloaded or unreachable service, a timeout or a lack of memory, or when its steps took `slow_step_factor` times as long as they usually do for that factory and arm. "Usually" needs five earlier runs that passed. A bad answer, a low score, a spend limit or a cancellation does not shrink it.
- **It then stays** where it is for `cooldown_sec`. Runs that had started before it shrank do not shrink it again.

The dashboard shows each queue's limit and what last lowered it, and every change is an event, `queue_limit_changed`. The file is read at every decision, so a change counts without a restart. When you turn it off, queues take their maximum again at once.

## Where finished files go

They go through the control plane into its artifacts folder, each of up to `worker_upload_max_mb` (2048).

To keep them in Cloudflare R2 instead, give both the control plane and the workers `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.
