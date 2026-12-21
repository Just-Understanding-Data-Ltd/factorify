# Optional native execution

Temporal is opt-in. Its service, namespace and persistence are provisioned outside this repository. The scaffold supplies a small native dispatcher and exactly two Temporal worker types: `rendering` and `agent-runtime`. The dispatcher is a Temporal client, not a third Temporal worker. No Temporal server is started by setup.

| Runtime | Responsibility |
| --- | --- |
| API Workers | HTTP, authentication, permissions and application data |
| Cloudflare Workflows | HTTP jobs, credit reservation, notifications and waiting for results |
| rendering | Native rendering activities on operator-managed hardware |
| agent-runtime | Custom agent runtime activities on operator-managed hardware |
| Native dispatcher | Durable event delivery into Temporal and completion wakeups back to Cloudflare |

## Configure

Run `pnpm run setup` or use the flags in [SETUP.md](SETUP.md). For staging/prod, configure their actual endpoints and namespace. Set TLS and `--auth api-key` or `--auth mtls` when required by your existing service. Keep credentials in 1Password, never setup flags or config JSON.

Setup generates `.env.temporal.dev`, `.env.temporal.staging` or `.env.temporal.prod` with `op://` references only. Populate the referenced fields. The bridge secret must have at least 32 characters and match on the native dispatcher, native workers, API Worker and jobs Worker. Setup adds its reference to the remote Worker secret template. Native Temporal credentials are uploaded only to native hosts, never to Cloudflare.

For staging/prod Postgres, native hosts need `POSTGRES_CONTROL_DB_URL`, `POSTGRES_SHARD_0_URL` and `POSTGRES_SHARD_1_URL`. Local Cloudflare origin variables can also supply these connections. Use direct/session connections. Hyperdrive does not support LISTEN or session state. API inserts through Hyperdrive still invoke the server-side trigger. Keep query caching disabled. Tenant binding aliases for the same physical database share one LISTEN session; each event resolves its canonical binding from the directory. Use the same host/port/database endpoint for aliases. Local development uses managed worktree schemas and the shared connection resolver; run pnpm infra:ensure first. See [WORKTREES.md](WORKTREES.md).

For D1, configure an HTTPS native dispatcher endpoint reachable by the Queue consumer, the shared bridge secret, and the API URL reachable by native hosts. A local loopback HTTP URL works for local tests; remote deployments require HTTPS. Expose the dispatcher with operator-managed ingress or a tunnel. The server defaults to loopback port 4311; use `NATIVE_DISPATCH_HOST` and `NATIVE_DISPATCH_PORT` for operator-managed ingress. This repository does not create a tunnel or install a host service.

Temporal client certificate/key fields contain PEM values; optional `TEMPORAL_SERVER_CA` contains the PEM root certificate. Inject all of them through 1Password. Namespace authentication must already be configured on the external service.

## Start and verify

Start the persistent local API/jobs runtime with `op run --env-file=.env.temporal.dev -- pnpm dev` before native workers. This injects the bridge secret into its ignored runtime configuration. Local CLI draining leaves native events pending for that persistent runtime; an invocation-owned runtime cannot own a workflow waiting for native completion.

Use the same checkout and environment for the dispatcher and both workers. Local queue prefixes and dispatcher ports come from the persistent worktree manifest. The configured local service and namespace are shared; queue and workflow IDs remain isolated. Staging/prod use the configured prefix, which must be unique per project/environment.

```sh
op run --env-file=.env.temporal.dev -- pnpm native:dispatcher
op run --env-file=.env.temporal.dev -- pnpm native:rendering
op run --env-file=.env.temporal.dev -- pnpm native:agent-runtime
```

Run each command in its own terminal or operator-managed process supervisor. For remote environments set `NATIVE_ENVIRONMENT=staging` or `prod` before starting each process. Workers shut down through the Temporal SDK on SIGINT/SIGTERM; the dispatcher drains owned work and closes its sessions. Setup refuses to switch the database while native processes from that worktree are running. Restart native processes after changing configuration.

Run native processes under a supervisor that restarts them on a non-zero exit. During a Temporal outage they behave as follows:

- Startup: the dispatcher and workers connect and describe the namespace, and workers then build their Temporal worker, retrying transient failures with jittered backoff (1s growing to 30s) on one 30-minute budget. Failures log at warn for five minutes, then at error. When the budget runs out the process exits 1 and the supervisor starts a fresh one. A worker build error that retrying cannot fix, such as a workflow bundle that does not compile, exits 1 immediately.
- Running worker: if the run loop ends without a requested shutdown, for example a namespace describe failure while Temporal's database is down, the worker logs an error and exits 1 instead of staying alive with nothing polling. It exits 0 only after SIGINT/SIGTERM when the worker stopped cleanly.
- Exit backstop: once shutdown starts, the process exits within 60 seconds even if draining or closing the Temporal or telemetry connection hangs. This covers the dispatcher too, and a startup failure as well as a requested shutdown.
- Cleanup: every cleanup step (connection close, telemetry flush, process-slot release) runs even if an earlier one fails, and the process always ends with an explicit exit. A failed close exits 1. The telemetry flush is bounded at 5 seconds; a flush that fails or hangs is logged and does not change the exit code.

The scaffold defines no Temporal schedules, so there is no boot-time schedule reconciliation. If you add schedules, reconcile them in the background after the worker starts polling, retrying with backoff, so a slow Temporal service never blocks or crashes the worker.

```sh
op run --env-file=.env.temporal.dev -- pnpm run setup doctor --connect
op run --env-file=.env.temporal.dev -- pnpm run setup smoke --target rendering
op run --env-file=.env.temporal.dev -- pnpm run setup smoke --target agent-runtime
```

Worker smoke starts a bounded Temporal workflow directly and waits for its result. It proves worker connectivity and queue registration. It does not reserve credits or exercise application dispatch. For an end-to-end smoke job, inject `NATIVE_SMOKE_TOKEN` for an existing tenant administrator and add `--tenant <tenant-id>`. This creates a one-credit `smoke` job through the authenticated API; the result includes a status command. It is an explicit write and requires the running API/jobs Workers and dispatcher.

## Dispatch and recovery

Postgres: a transaction persists the event, and a statement-level AFTER INSERT trigger emits an empty `outbox_new_event` notification on commit. The dedicated native session LISTENs before startup draining. Notifications coalesce into one drain; startup and reconnect drain missed work. The 60-second configurable recovery sweep handles missed wakeups, scheduled retries and expired leases. A 30-second heartbeat checks connection liveness. Notifications are wakeups; the durable event rows are authoritative.

D1: a dedicated Cloudflare Queue pushes to a jobs Worker, which validates the stored event and canonical tenant placement before calling the authenticated native HTTP dispatcher. Native hosts do not poll Cloudflare's Queue. Queue acknowledgement requires an accepted Temporal start or a verified identical execution. Exhausted attempts leave a dead delivery receipt and go to the Queue DLQ; the outbox sweep skips dead receipts.

Temporal workers use the SDK's normal task-queue long polling. Avoiding polling here means avoiding frequent application outbox scans and external Queue pull consumers.

Delivery receipts distinguish the Cloudflare and Temporal consumers. Existing Cloudflare events retain their published marker for compatibility. Postgres claims use `FOR UPDATE SKIP LOCKED`, a unique claim token and a bounded lease. The database transaction commits before the Temporal RPC. Workflow IDs include project/environment, tenant and job identity, use REJECT_DUPLICATE, and verify the existing type and queue before accepting redelivery. Crashing after a start but before receipt acknowledgement recovers the same execution.

Failed Postgres deliveries retry with exponential backoff for five days, measured from the event's creation, so a multi-day Temporal outage does not exhaust them. Delays start at one minute (the default recovery sweep interval), double to a 30-minute cap, and lose up to 20% to jitter: 1, 2, 4, 8, 16, then 30 minutes. That is roughly 245 to 305 attempts inside the window. A delivery is marked dead only when it fails after the five days have elapsed, whatever its attempt count. The policy lives in `apps/native/src/outbox-retry.ts`. A replay resets the attempt count but not the event's age, so a replayed event older than five days gets one attempt; replay it again if it fails. D1 uses six total Queue attempts. Inspect `pnpm cli native deliveries` for delivery receipts, then explicitly replay a repaired event with `pnpm cli native replay --id <event-id>`. A replay does not create a second execution with a different ID. Inspect Temporal histories with the Temporal CLI and inspect the Cloudflare DLQ when diagnosing an exhausted delivery. Neither setup nor doctor silently replays failures.

Completion is durable before wakeup. Postgres native activities compose the same public application/domain Effect services with direct database clients and a fresh directory-resolved tenant scope. D1 activities use authenticated internal API calls with stored event references. Caller-supplied targets, arbitrary user IDs and stale shard IDs do not grant job authority.

The Cloudflare coordinator reserves credits before writing `native.requested`, waits for the completion event, and reads the stored result before finalising credits. Lost completion signals reconcile against the durable row at the job deadline. A completion wakeup restarts an errored coordinator using its idempotent steps; explicitly terminated coordinators are respected. Failure/cancellation releases the hold; success commits the reserved fixed price. Notifications and email stay in Cloudflare. Jobs have a maximum 23-hour deadline and reservations include a one-hour settlement margin, staying within the credit service's 24-hour maximum. An outage lasting beyond that margin can require financial reconciliation; incompatible credit finalisations are rejected, never silently overwritten.

Cancellation persists terminal state and cancellation/completion events. Late native success cannot revive a cancelled job. If cancellation reaches the dispatcher before a Temporal execution exists, the stored cancelled state prevents a later activity from running.

## Add project workloads

`apps/native/src/registry.ts` is the typed registration point. Each target ships only `smoke`. Add a job kind to the appropriate target using an async handler receiving the validated `job` identity/deadline, `input`, a cancellation `signal` and `heartbeat`. Place FFmpeg/tool subprocesses in rendering handlers and the chosen agent SDK in agent-runtime handlers. IO belongs in activities; Temporal workflow code stays deterministic. Keep large inputs/outputs in object storage and return references; job payloads/results are limited to 16 KiB.

Activities may retry. Use stable job IDs for provider idempotency and filesystem outputs, honour cancellation, and do not assume an external side effect runs exactly once. Deploy the updated registration code to the dispatcher and the relevant worker together. The scaffold calls no model or rendering API by default.

## Tests

`pnpm test:native` starts an invocation-owned disposable Postgres container and the Temporal SDK's ephemeral test service. It verifies commit/rollback notifications, startup recovery, leases, five-day failure retention with capped backoff and both smoke queues. Ordinary application integration tests use the selected real database and substituted native transport. Cloudflare coordinator tests run the actual Workflow class and verify credits and Queue acknowledgement. No test uses another project's shared services or live provider credentials.

References: [Postgres LISTEN](https://www.postgresql.org/docs/current/sql-listen.html), [NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html), [Hyperdrive feature support](https://developers.cloudflare.com/hyperdrive/reference/supported-databases-and-features/), [Cloudflare Workflow events](https://developers.cloudflare.com/workflows/build/events-and-parameters/), [Temporal TypeScript Worker](https://typescript.temporal.io/api/classes/worker.Worker).
