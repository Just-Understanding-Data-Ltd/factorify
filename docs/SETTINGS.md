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

## Better instructions (GEPA)

Factorify can have an agent read the runs that went wrong and write better instructions for one of a factory's agents. It is off, and it costs money, so it takes two switches. The first is in `config.toml`, followed by a restart of the control plane:

```toml
[gepa]
enabled = true
provider = "claude"  # who proposes: the id of a provider instance
max_per_day = 3      # for all factories together, by UTC day
every_runs = 0       # 0 waits for you to ask; 20 also asks by itself after every 20 finished runs
```

The second is [`improve` on the factory](WORKFLOWS.md#better-instructions-from-runs-that-went-wrong), which names the agents.

Then press **Propose** on the workbench's Bandits page, or run `pnpm factorify cp bandits.triggerGepa --factoryId my-factory`. The proposal is a run like any other, on its own queue `factorify-gepa`, so any worker with that provider carries it out. It becomes a candidate arm, and the page shows what went wrong and the instructions before and after. No run uses a candidate until you activate it.

## Where finished files go

They go through the control plane into its artifacts folder, each of up to `worker_upload_max_mb` (2048).

To keep them in Cloudflare R2 instead, give both the control plane and the workers `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.
