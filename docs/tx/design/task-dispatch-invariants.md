# Task dispatch invariants

**Kind**: design
**Status**: changing
**Version**: 1

## Problem Definition

Factorify hands runs to workers the way Temporal hands out activity tasks: a worker claims the next
queued run under a lease, renews the lease while it works, and completes the run fenced by its attempt
number. A worker may be slow, out of date, cut off or gone, so the control plane decides what it may take
and whether its answer still counts.

Run lifecycle, signals, approvals, journal, child runs, cancellation and timeouts are in
durable-execution-invariants, whose run state machine every status change here goes through.

## Goals

- The control plane, not the worker's goodwill, enforces fencing, lease expiry, capabilities, worker and queue concurrency and queue spend caps at claim, renew and complete.
- Every attempt is recorded with its worker and outcome, lease loss requeues with backoff, and retryable and non-retryable failures are told apart.
- The worker follows one tested runtime policy for retries, lease renewal, aborts, spend reporting, workspaces and shutdown.
- Schedules fire each slot at most once, and after an outage the latest one if it is within the catch-up window, pushes are idempotent, reads never write, and closed history is pruned while immutable logs are kept.

## Architecture

Checks live in domain services under packages/domains/* and in packages/application.
apps/control-plane and packages/worker are thin adapters.

What a worker must send and what it is told is in packages/application/src/features/workers and
platform/schemas.ts (INV-DISPATCH-001, 005).

In packages/application/src/workflows:
- dispatch.ts: the transactions that claim a run, renew its lease and release it
  (INV-DISPATCH-002 to 009).
- claim-rules.ts: what a claim asks of a worker, which the diagnosis of a run gives as its reasons
  (INV-DISPATCH-006, 007).
- diagnosis: why a run or a queue does not move, and which workflow versions are missing (INV-DISPATCH-052).
- queues-andon.ts: completions and pushes (INV-DISPATCH-010, 011, 022, 026, 037).
- queue-limit.ts: what a finished attempt says about its queue's limit, and which failures are an
  overload (INV-DISPATCH-032 to 036).
- run-workflow: when a run is left for another worker, keeps what its next step needs (INV-DISPATCH-006).
- worker-runtime.ts: the worker's rules for renewals, aborts, folders and shutdown, which
  packages/worker follows (INV-DISPATCH-013 to 018).
- maintenance.ts: the periodic work: due schedules, lost leases, clocks, timeouts and retention.

In apps/control-plane/src, http-security.ts: who may call, and from which page (INV-DISPATCH-078 to 081).

In apps/cli/src/commands, update-here.ts brings a machine to another version (INV-DISPATCH-058).

In packages/domains:
- queues/src/queued-runs.ts: the queued runs in the order they are claimed.
- queues/src/control-plane-queues.ts: whether a queue admits another run, and its adaptive limit, which
  moves by the rules in adaptive.ts (INV-DISPATCH-008, 031 to 035).
- hosts/src/worker-registry.ts: what a worker registered, which process it is, and how many runs
  it holds (INV-DISPATCH-006, 007, 050).
- factory-runs/src: run-leases.ts (renewing and releasing a lease, and who may complete a run),
  run-inputs.ts (whether an input has run already), run-attempts.ts (one record for each attempt),
  retry-policy.ts (the backoff) and run-retention.ts (INV-DISPATCH-002 to 004, 009 to 011, 022, 024 to 026).
- agents/src: the conversations of a run's agents: agent-transcripts.ts (messages and stream items) and
  agent-sessions.ts (INV-DISPATCH-060, 063, 065). A trigger in the application layer's db/migrations.ts closes
  what an attempt left open (INV-DISPATCH-064).
- factories/src/workflow-schedules.ts and schedule.ts (INV-DISPATCH-019 to 021, 028, 038 to 041, 057).

The settings are in the [retry], [schedules] and [retention] sections of config.toml.

## Also held, without an id
- A lease's length is kept within bounds, whatever the worker asks for.
- A push takes at most 500 items.

## Data Model

| Table.column | Values | Meaning |
|--------------|--------|---------|
| factory_runs.not_before | ISO-8601 UTC, or NULL | A queued run is claimable only when it is NULL or at or before now (INV-DISPATCH-009), or more than a day away (INV-DISPATCH-085) |
| factory_runs.required_capabilities | JSON list, or NULL | What the run's next step needs; NULL means any worker (INV-DISPATCH-006) |
| run_activities.activity_kind | attempt | One row for each claimed attempt; a lost lease closes it timed_out, and a worker that is stopped closes it cancelled (INV-DISPATCH-003) |
| agent_messages.id | text | The sender's own id, or one made here for a sender without one (INV-DISPATCH-060) |
| workers.instance_id | text, or NULL | The process that registered the worker, by an id it makes up when it starts; NULL when it did not say (INV-DISPATCH-050) |

A completion may say `retryable`, which is false by default (INV-DISPATCH-010).

## Invariants

| ID | Rule | Enforcement | Reference |
|-----|------|-------------|-----------|
| INV-DISPATCH-001 | Every call by which a worker renews, opens, carries out, leaves or ends a run it claimed, or sends a file for it, shall carry the attempt number from its claim, and the control plane shall refuse one without it with bad_request, changing nothing. With another attempt's number a renewal shall be answered renewed false and any other call shall be refused with conflict, changing nothing of the run but the spend it reports (INV-DISPATCH-011). What a worker writes to a run's conversations may name it (INV-DISPATCH-063), and an enrichment names none. (leases) | integration_test | packages/application/src/features/workers/use-cases.test.ts |
| INV-DISPATCH-002 | If a renewal arrives at or after the run's lease_expires_at, then the control plane shall refuse it (renewed false) and leave lease_expires_at unchanged, even when the reaper has not yet reclaimed the run. (leases) | integration_test | packages/application/src/workflows/dispatch.test.ts |
| INV-DISPATCH-003 | When a run is claimed, the control plane shall open one run_activities attempt record (attempt number, worker id, started_at) in the claim transaction; when that attempt completes, is released or is reclaimed, it shall close the record with its outcome and write one per-run event naming the attempt, the previous worker and the outcome (released when its worker was stopped, requeued or dead_lettered when its lease was lost, retried, cancelled, passed or failed) in the same transaction. (leases) | integration_test | packages/application/src/workflows/dispatch.test.ts |
| INV-DISPATCH-004 | When the reaper or a deregistration releases a run that holds a pending cancel request, the control plane shall transition it to cancelled with reason cancel_requested instead of requeueing or dead-lettering it. (leases) | integration_test | packages/application/src/workflows/dispatch.test.ts |
| INV-DISPATCH-005 | When a lease renewal is answered, the control plane shall return the TTL it granted, the new lease_expires_at and cancelRequested, which is true exactly when the run holds a pending cancel request. (leases) | integration_test | packages/application/src/features/workers/use-cases.test.ts |
| INV-DISPATCH-006 | When a worker claims, the control plane shall never lease it a run whose required_capabilities name one the worker did not register or has no room in, and shall skip that run for the next claimable one; a run that names none may go to any worker that has its workflow. (workers) | integration_test | packages/application/src/workflows/dispatch.test.ts |
| INV-DISPATCH-007 | If a worker already holds as many running leases as its registered max_concurrency, then the control plane shall return no job to its claim and change nothing. (workers) | integration_test | packages/application/src/workflows/dispatch.test.ts |
| INV-DISPATCH-008 | When a worker claims, the control plane shall skip every queue that already has max_concurrency running runs or whose billed spend since UTC midnight has reached its spend_cap_millicents, and shall lease from the next eligible queue or return no job. (workers) | integration_test | packages/application/src/workflows/dispatch.test.ts |
| INV-DISPATCH-009 | When a lease is lost (it expired, or its worker sent no heartbeat) and the run is requeued, the control plane shall set not_before to now plus min(max_interval, initial_interval x coefficient^(made - 1)), where made is how many of its attempts count (INV-WF-010), this one and those that found no room at a provider (INV-DISPATCH-086) included, and claim shall not lease a queued run whose not_before is later than now. When a worker that is stopped hands a run back, by deregistering or by a completion that says worker_shutdown, the control plane shall queue the run with no wait, however many tries it has used. (retries) | integration_test | packages/application/src/workflows/dispatch.test.ts |
| INV-DISPATCH-010 | Unless the run holds a pending cancel request, which ends it cancelled whatever is reported (INV-DUR-007), or the worker reports that it was stopped (INV-DISPATCH-009), when a worker completes an attempt with ok false and retryable true and fewer than max_attempts of the run's attempts count, this one included (INV-WF-010), the control plane shall requeue the run with the retry backoff and record the failure on the attempt; when retryable is false or absent, or the limit is reached, it shall fail the run at once. (retries) | integration_test | packages/application/src/workflows/queues-andon.test.ts |
| INV-DISPATCH-011 | If a completion arrives at or after the run's lease_expires_at, then the control plane shall refuse it with conflict, leave the run's status unchanged, and still record the attempt's spend once. (leases) | integration_test | packages/application/src/workflows/queues-andon.test.ts |
| INV-DISPATCH-012 | When a control-plane call fails, the worker shall retry only network errors and HTTP 408, 425, 429 and 5xx, and shall stop at once on every other 4xx status. (worker-runtime) | integration_test | packages/worker/src/client.test.ts |
| INV-DISPATCH-013 | When a renewal grants a TTL, the worker runtime policy shall schedule the next renewal no later than one third of the granted TTL, whatever interval is configured. (worker-runtime) | integration_test | packages/application/src/workflows/worker-runtime.test.ts |
| INV-DISPATCH-014 | When the worker stops, the runtime policy shall bound drain wait, abort wait and the deregister call so their sum plus a one second margin stays within the service manager's stop timeout (launchd's 20 seconds by default). (worker-runtime) | integration_test | packages/application/src/workflows/worker-runtime.test.ts |
| INV-DISPATCH-015 | If an attempt's abort signal fires before its agent process is spawned, then the worker runtime shall never spawn it. It shall report a cancelled attempt always, and one that lost its lease or was stopped with its worker only when it still owes spend (INV-DISPATCH-016). (worker-runtime) | integration_test | packages/providers/core/src/process.test.ts |
| INV-DISPATCH-016 | When an attempt ends with spend the control plane has not heard of, the worker runtime shall report it with the attempt number, once for each step that owes it, in a completion that is marked retryable unless the run was cancelled, so that a control plane that still holds the lease tries the run again while it has attempts left. What could not be reported, because the worker was killed or the control plane did not answer, it shall tell when it next starts. A conflict is final, since the spend is recorded all the same. (worker-runtime) | integration_test | packages/worker/src/create-worker.test.ts |
| INV-DISPATCH-017 | When the worker prepares the folder a run's steps work in, the runtime policy shall key it by control plane and run id alone, so that a later step or attempt on that machine finds the files an earlier one left until the folder is swept, and no two runs share one, and shall refuse an unsafe run id. The sweep, which removes folders that nothing has touched for a week, shall count the start of a step as a touch. (worker-runtime) | integration_test | packages/application/src/workflows/worker-runtime.test.ts |
| INV-DISPATCH-018 | When a step asks its agent and the latest message of that step's conversations is an operator's that waits for an answer, with text or with attachments alone, the worker runtime shall have that message answered, once, in place of one of the step's own questions, and shall leave the messages for other steps alone. (worker-runtime) | integration_test | packages/worker/src/step-host.test.ts |
| INV-DISPATCH-019 | When the scheduler fires a schedule automatically, the control plane shall recheck inside the firing transaction that the schedule still exists, is active and is due (next_run_at at or before now, or a buffered fire with no active runs), and shall create no runs otherwise. (schedules) | integration_test | packages/application/src/workflows/workflow-schedules.test.ts |
| INV-DISPATCH-020 | When slots of an active schedule are due, the control plane shall take the latest and skip it only if that slot itself is older than the catch-up window, and shall count every earlier one in skipped_runs (at most 1,000 at a time). It shall record what it did (as schedule_missed when the latest was too old) in the transaction that sets next_run_at to the first slot after now that it has not fired yet. (schedules) | integration_test | packages/application/src/workflows/workflow-schedules.test.ts |
| INV-DISPATCH-021 | When a cancel_other schedule fires while earlier runs are open, the control plane shall cancel them through the run cancellation of durable-execution-invariants (queued runs cancelled, running runs given a cancel request), with reason schedule_overlap and actor system:scheduler, in the firing transaction, and shall create the new runs only once none of the earlier ones is open. (schedules) | integration_test | packages/application/src/workflows/workflow-schedules.test.ts |
| INV-DISPATCH-022 | When a queue push names a runId that already exists, the control plane shall report it as a duplicate and create nothing if the existing run has the same factory, title, input and, when the push names an arm, that arm, and shall refuse the whole batch with conflict naming the id otherwise, never failing with a server error. A new id that differs from another run's only in case, in a push or for a child run, shall be refused with conflict, since a disk may keep both runs' files in one folder. When the runId is new, INV-DISPATCH-026 says whether the input is queued. (api-idempotency) | integration_test | packages/application/src/workflows/queues-andon.test.ts |
| INV-DISPATCH-023 | When any registered use case whose HTTP method is GET runs against a seeded control-plane database, the control plane shall leave every table's rows unchanged and shall answer it while another connection holds the database's write lock. (api-idempotency) | integration_test | packages/application/src/read-only.test.ts |
| INV-DISPATCH-024 | When retention runs, the control plane shall delete workflow_journal, workflow_signals, run_activities and run_spans rows only for runs in a terminal status whose updated_at is older than the retention period, and shall never delete a row belonging to a non-terminal run. The run itself, the records of its files and what was decided on it shall be kept. An open parent shall still replay with the result of a child whose history was deleted. (retention) | integration_test | packages/application/src/workflows/run-retention.test.ts |
| INV-DISPATCH-025 | The control plane shall keep factory_events, audit_log and spend_entries immutable: their triggers reject every UPDATE and DELETE, and retention never targets them. A correction of what was spent shall be a new row. (retention) | integration_test | packages/application/src/workflows/run-retention.test.ts |
| INV-DISPATCH-026 | When a queue push repeats the factory, title and input of earlier runs, under a new runId or none, the control plane shall skip it as a duplicate and name one of those runs while any of them is open, passed or rejected, and shall queue it as a new run when every one of them failed, timed out, or was cancelled or terminated. When the push names an arm, only the runs of that arm shall count, so that the same input can be made once with each arm. (api-idempotency) | integration_test | packages/application/src/workflows/queues-andon.test.ts |
| INV-DISPATCH-027 | When an operator resumes a run from a stage, the control plane shall leave the run in its own queue and that queue's status and failure count unchanged, so a run resumed on a paused queue waits until the queue itself is resumed. (workers) | integration_test | packages/application/src/workflows/workflow-engine.test.ts |
| INV-DISPATCH-028 | Every slot of an active schedule shall be fired, buffered or counted in skipped_runs. A schedule shall hold one buffered slot at most, count a further one, and drop the one it holds neither for a run started by hand nor for a slot that falls due, except that under cancel_other the newer slot takes its place and it is counted; saving it with the timing it already has shall keep its due slot; and one that cannot be fired shall stay due without holding back the others. (schedules) | integration_test | packages/application/src/workflows/workflow-schedules.test.ts |
| INV-DISPATCH-029 | When a signed webhook delivery arrives, the control plane shall take it once per trigger. It is a duplicate when what its signature covers was taken before, however that is split into an id and a body, so that a captured delivery cannot be replayed under another id. It is also a duplicate when its delivery id was taken before, whatever its body, so that a sender that changes a body and tries again makes no second run. One body shall be taken again for each new delivery id when the signature covers `<delivery id>.<body>`. An operator's test shall not use up a real delivery. (webhooks) | integration_test | packages/application/src/workflows/webhook-triggers.test.ts |
| INV-DISPATCH-030 | If a caller sends an event that records what the control plane itself did (a run's transitions, resets, cancel requests and attempts, or a retention pass), then the control plane shall refuse it: retry limits, execution timeouts and retention are decided by those events. (events) | integration_test | packages/application/src/operations.test.ts |
| INV-DISPATCH-031 | While a per-run spend cap is enforced, the control plane shall count what the running runs may still spend under it against the daily cap and against their queue's cap when a worker claims, so that runs claimed together cannot pass those caps together; at most the last run claimed can pass one. When a step starts, the control plane shall say which leaves the run the least, its own cap, what is left of the day's or what is left of its queue's, and how much that is, and the worker shall check every paid call against what it was told last and refuse one that would pass it, naming the cap. Runs that go on at the same time can still pass a cap of the day by what each buys within one step. (workers) | integration_test | packages/application/src/workflows/run-workflow/spend-caps.test.ts |
| INV-DISPATCH-032 | While queues are adaptive, the control plane shall keep each queue's limit between its min_concurrency (at least 1) and its max_concurrency, whatever runs report and however the bounds change, and shall lease a run only while fewer of the queue's runs than that limit are running. A queue that keeps failing the same way runs one at a time all the same (INV-DISPATCH-037), which leaves its limit alone. (queues) | integration_test | packages/application/src/workflows/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-033 | While adaptive queues are switched off, the control plane shall admit runs up to max_concurrency, or one at a time as INV-DISPATCH-037 says, and shall leave every queue's limit, streak, cooldown and last signal as they are. (queues) | integration_test | packages/application/src/workflows/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-034 | When runs that were claimed before a queue's limit last came down fail with a congestion signal, or any run does within the cooldown, the control plane shall not lower the limit again. (queues) | integration_test | packages/application/src/workflows/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-035 | When an attempt ends, the control plane shall adjust its queue's limit at most once, in the transaction that ends the attempt, however often its end is reported, and shall not lower it when a run fails with what its child run failed with. (queues) | integration_test | packages/application/src/workflows/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-036 | While queues are adaptive, the control plane shall not count a failed attempt that says the outside is overloaded towards slowing its queue (INV-DISPATCH-037), nor take it for the end of another failure, when its run will be tried again; a run that fails for good shall count. (queues) | integration_test | packages/application/src/workflows/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-037 | When the same failure ends andon_consecutive_failures attempts of a queue in a row, the control plane shall raise an alert in the transaction that ends the last of them, so that no such completion is recorded without it, and shall lease one run of that queue at a time until one passes or fails otherwise, and shall leave the queue active: only an operator pauses a queue, and a failure ends its own run alone. (queues) | integration_test | packages/application/src/workflows/queues-andon.test.ts |
| INV-DISPATCH-038 | A schedule's slots shall be the clock times of its own time zone, UTC when it names none, whatever the time zone of the machine. (schedules) | integration_test | packages/domains/factories/src/schedule.test.ts |
| INV-DISPATCH-039 | On the day the clocks go forward, the first of a schedule's slots in the missing hour shall be fired, once, after the change. On the day they go back, a schedule that runs in every hour shall be fired in both passes of the repeated hour, and any other once, in the first. (schedules) | integration_test | packages/domains/factories/src/schedule.test.ts |
| INV-DISPATCH-040 | When a schedule is due while a run it started is open, one that sleeps or waits for a person included, the control plane shall count the slot as skipped under skip, keep it waiting under buffer_one until no run of the schedule is open, and start its runs at once under allow. (schedules) | integration_test | packages/application/src/workflows/workflow-schedules.test.ts |
| INV-DISPATCH-041 | While a schedule is paused the control plane shall fire none of its slots. When it is resumed, the next to fire shall be the first slot after that moment; those in between, and one that was waiting when it was paused, shall be neither fired nor counted. (schedules) | integration_test | packages/application/src/workflows/workflow-schedules.test.ts |
| INV-DISPATCH-042 | When two control planes have one database open, each slot of a schedule shall be fired once and each run leased to one worker at a time. (schedules) | integration_test | packages/application/src/workflows/maintenance.test.ts |
| INV-DISPATCH-050 | While a worker is online or draining and was heard of within workers.leaseReclaimTtlSec, the control plane shall refuse to register another process under its name, with a message that says to stop that one or to give this one a name of its own, and nothing that the other process asks shall change the worker's registration or its runs. A process that is refused shall wait: it registers once the name is free, and ends when the worker is heard of again. No caller shall be refused when it, or the worker that is registered, does not say which process it is, as workers from before this rule do not. (workers) | integration_test | packages/application/src/features/workers/use-cases.test.ts |
| INV-DISPATCH-051 | When a run's lease is lost and no attempts are left, the control plane shall save the failure worker_lost as the outcome of each step the lost attempt had started and not finished, notes aside, and queue the run once more after the first backoff, so that its workflow can catch the failure or compensate; a run that ends with that failure shall count for neither its arm nor its queue. If the attempt had no such step, the control plane shall end the run as failed with max_attempts_exceeded. (retries) | integration_test | packages/application/src/workflows/run-workflow/run-workflow.test.ts |
| INV-DISPATCH-052 | While a run that waits is pinned to a workflow version that no online worker lists, the diagnosis of the system shall name that version and the runs that need it, and the diagnosis of the run shall say so. When an update restarts workers, it shall first name each version that a run which is not over needs and that no worker will have afterwards. (diagnosis) | integration_test | packages/application/src/workflows/diagnosis/system-diagnosis.test.ts |
| INV-DISPATCH-053 | When workers claim, the control plane shall lease a queued run to one of them only, and never to one that is offline or draining. (workers) | integration_test | packages/application/src/workflows/run-workflow/run-workflow.test.ts |
| INV-DISPATCH-055 | When a completion of an attempt that the run had is sent more than once, also after its lease was lost, the control plane shall record what it cost once. (spend) | integration_test | packages/application/src/workflows/queues-andon.test.ts |
| INV-DISPATCH-056 | While [spend] enforced is true and what was billed since UTC midnight has reached daily_utc_max_millicents, the control plane shall lease no run. (spend) | integration_test | packages/application/src/workflows/dispatch.test.ts |
| INV-DISPATCH-057 | When the next slot of an active schedule lies later than its first slot after now, as after a clock that was ahead was put right, the control plane shall put it back to that slot, or to the first one after it that it has not fired yet. After a clock that was ahead by less than an hour it shall leave the next slot where it is, so that a slot that was skipped or held back meanwhile is not decided on again. When the clock has jumped ahead by two days or more, retention shall delete nothing for an hour, and a retention pass dated later than now shall not hold up the next. (schedules) | integration_test | packages/application/src/workflows/workflow-schedules.test.ts |
| INV-DISPATCH-058 | When Factorify is updated without --now, no service shall be restarted until every worker that is to be restarted has been drained and holds no run and, when a control plane is to be restarted, its database has been copied. When a step before the first restart fails or is stopped, those workers shall take work again, the checkout shall be put back, and nothing shall have been restarted. When a restart fails, the workers that were not restarted shall take work again. (updates) | integration_test | apps/cli/src/commands/update.test.ts |
| INV-DISPATCH-059 | When the code of a run's workflow blocks its worker, so that it renews no lease, the control plane shall release every run of that worker once its lease has run out, and shall end the run that blocks as failed when it has no attempts left. (leases) | integration_test | apps/cli/src/worker-process.e2e.test.ts |
| INV-DISPATCH-060 | When a worker sends a message of a conversation again with the id it gave it the first time, the control plane shall keep it once and answer with the message it stored. An id that a message of another run or conversation has shall be refused as a conflict. (transcripts) | integration_test | packages/domains/agents/src/agent-transcripts.test.ts |
| INV-DISPATCH-061 | When an agent has answered, the worker shall try to store the answer in its session for as long as it tries to save a step's outcome, and shall not finish the step with an answer that is not stored: it shall hand the step back with the turn's cost, to be tried again while the control plane cannot be reached, and for good when the control plane refused the answer. (worker-runtime) | integration_test | packages/worker/src/step-host.test.ts |
| INV-DISPATCH-062 | When a step answers its operator, the worker shall give the agent every message the operator wrote in that conversation since its last answer, in order; a turn that failed for now shall not count as an answer, and neither shall the answer to another question of the step. (worker-runtime) | integration_test | packages/worker/src/step-host.test.ts |
| INV-DISPATCH-063 | When a worker names the attempt it writes for and no longer holds the run's lease for it, the control plane shall refuse its message, stream item or session with conflict and store nothing. (transcripts) | integration_test | packages/domains/agents/src/agent-transcripts.test.ts |
| INV-DISPATCH-064 | When an attempt ends, however it ends, the control plane shall mark every transcript item the attempt left in progress as failed and cut short, and shall leave no session of the run active; a session that a person resumes after that shall stay active. (transcripts) | integration_test | packages/application/src/workflows/run-workflow/transcripts.test.ts |
| INV-DISPATCH-065 | When a run's workflow has returned while the last message of a step is an operator's without an answer, the control plane shall close that message with a note that the run ended first; a run whose workflow failed keeps it, since a resume may still answer it. (transcripts) | integration_test | packages/application/src/workflows/run-workflow/transcripts.test.ts |
| INV-DISPATCH-066 | While an agent's turn runs, the worker shall post its events one at a time and in order, and shall start none after the turn's final message; the step's result shall not depend on whether they arrived. (worker-runtime) | integration_test | packages/worker/src/agent-bridge.test.ts |
| INV-DISPATCH-067 | When the control plane goes away for less than a minute and is back before the lease of a run under way has run out, the run shall go on without repeating a step or using a try. When the lease has run out by then, the run shall go on from its last finished step in another attempt. (leases) | integration_test | packages/worker/src/typed-workflow-failures.e2e.test.ts |
| INV-DISPATCH-068 | When a worker claims, the control plane shall look at the claimable runs of all active queues in order of priority (high, normal, low) and then of age, and shall lease the first that this worker and its queue can take. (queues) | integration_test | packages/domains/queues/src/queued-runs.test.ts |
| INV-DISPATCH-078 | When a request that is not a GET or HEAD says that a page from elsewhere asked for it, the control plane shall refuse it with unauthorized before any handler runs: when Sec-Fetch-Site is there and is neither same-origin nor none, or when it does not say same-origin and there is an Origin that is neither the address in Host nor one of FACTORIFY_ALLOWED_HOSTS. A signed webhook delivery, which its signature vouches for, and a request with neither header shall not be refused for this. The refusal shall not ask a browser that has signed in to do that again, which would hide the reason. (access) | integration_test | apps/control-plane/src/request-pipeline.test.ts |
| INV-DISPATCH-079 | While the use of a service account cannot be noted, as when somebody else holds the database's write lock, the control plane shall still admit its token, and shall try to note it at most once a minute. When the service accounts cannot be read, a request with a service account's token shall answer 500, which a worker tries again, and not 401. (access) | integration_test | apps/control-plane/src/operator-token.test.ts |
| INV-DISPATCH-080 | Before the control plane writes to an open event stream, it shall check again that the stream's token admits an operator, and shall end the stream without writing when it does not, as when its service account was revoked. (access) | integration_test | apps/control-plane/src/operator-token.test.ts |
| INV-DISPATCH-081 | While an operator token is set, the MCP endpoint shall answer every request that has neither an operator's nor a worker's token with 401, also one that only asks which tools there are. (access) | integration_test | apps/control-plane/src/operator-token.test.ts |
| INV-DISPATCH-083 | When systemd stops a service that Factorify installed, only the service's own process shall be told to end, and what it leaves behind shall be ended after it. When factorify update restarts a service whose unit is as an older version wrote it, without this, it shall renew the unit first. It shall leave a unit that a person changed as it is. (worker-runtime) | integration_test | apps/cli/src/machine/services.test.ts |
| INV-DISPATCH-084 | When a worker is gone, however it ended, every agent and command that it had running shall be ended with what it started: asked first, and with force after five seconds. What guards a program for this shall end with it, so that it never ends another program that got the same number. (worker-runtime) | integration_test | apps/cli/src/worker-process.e2e.test.ts |
| INV-DISPATCH-085 | When a queued run may be claimed again only more than a day from now, which is longer than any retry waits, the control plane shall take it as due: its retry was dated by a clock that was ahead. It shall tell by the numbers of a run's attempts, and never by times, which of them a step has used, so that each counts after a clock was put back as well. (retries) | integration_test | packages/application/src/workflows/dispatch.test.ts |
| INV-DISPATCH-075 | When a worker cannot read the control plane's answer to a claim, it shall take no more runs, shall say once that the control plane is newer than it and that it has to be updated, shall finish the runs it holds and then end as one that is stopped does. If the answer says which run it gives, the worker shall give that run back at once, without using up a try, and so it shall with a run that a claim gives it after that. An answer that is not JSON does not come from a control plane, and counts as no answer. (worker-runtime) | integration_test | packages/worker/src/worker-loop.test.ts |
| INV-DISPATCH-076 | When a worker cannot read an answer about a run it holds that a newer worker may be able to read, it shall not fail the run for good. If it is an answer about the run's journal, the worker shall give the run back without using up a try, and shall take no more runs (INV-DISPATCH-075). (worker-runtime) | integration_test | packages/worker/src/worker-loop.test.ts |
| INV-DISPATCH-077 | When a claim gives a worker a run that the same process still works on, the worker shall stop the older attempt as one that lost its lease, and shall start the new one only after the older has ended and told what it spent, also when both attempts have the same number. The older attempt shall not use up one of the run's tries. (worker-runtime) | integration_test | packages/worker/src/typed-workflow-failures.e2e.test.ts |
| INV-DISPATCH-086 | When an attempt fails because a provider has no room, with a signature that starts with provider_rate_limit_, and the step that failed had no cost of its own in that attempt, it shall not count against the retry limit while less than 24 hours have passed since the first such failure after the run last finished a step or an eval, or was last resumed by an operator. The control plane shall queue the run again after the retry backoff, which grows with every such attempt up to max_interval, and the run's diagnosis shall name the provider and say since when it has had no room and when it is asked again. After the 24 hours all of those attempts shall count. An attempt whose step had a cost shall count at once, so that a key does not pay for the start of the same answer all day. (retries) | integration_test | packages/application/src/workflows/run-workflow/run-workflow.test.ts |
| INV-DISPATCH-070 | When a step of a run starts while another one's cost is being reported, the worker shall count that cost once against the run's limits, whether it first hears of it in the control plane's total or in the answer to its report. (spend) | integration_test | packages/worker/src/step-host.test.ts |
| INV-DISPATCH-071 | When the cap of the day or of a run's queue refuses a paid call of the run, the control plane shall put the run back on its queue, and shall not lease it again that UTC day, unless the cap was spent and is raised. The run shall then go on with its finished steps. That shall use up no try, unless the step that was refused had already paid for something: it buys that again when it is done again. (spend) | integration_test | packages/application/src/workflows/run-workflow/spend-caps.test.ts |
| INV-DISPATCH-072 | When a limit in [spend] or a queue's spend_cap_millicents is written in quotes in config.toml, the control plane shall take it for what it says. While one of them cannot be read, it shall start all the same, count a limit as 0, a flag as on and a list of providers as one that allows nobody, and say so in the configuration's warnings. (spend) | integration_test | packages/config/src/config-warnings.test.ts |
| INV-DISPATCH-073 | While a cap on spend is on, when an agent's key has paid for an answer that came without a price, the worker shall refuse the attempt's next paid call to that provider for good, and say that the cap cannot be kept with a provider that names no price. A turn that the agent's own sign-in covers shall never be refused. (spend) | integration_test | packages/worker/src/step-host.test.ts |

## Failure Modes

| ID | Description | Mitigation |
|-----|-------------|------------|
| - | A worker that a workflow's code has blocked never comes back by itself, and does not hear a stop signal: a person has to kill the process. The other runs it held lose a try each time (INV-DISPATCH-059). | - |
| - | A run waits a week for a person, its workflow gets a new version meanwhile, and the old one is left out of previousWorkflows. After the approval the run stays queued for good, and nothing had said so. Made visible by INV-DISPATCH-052. | - |
| - | The disk is full for a moment after a run is recorded as failed, and nobody is told that its queue keeps failing. Prevented by INV-DISPATCH-037. | - |
| - | A step that needs a GPU is leased to a CPU worker and fails or burns paid calls. Prevented by INV-DISPATCH-006. | - |
| - | A worker that over-polls, or a queue with a spend cap, takes more runs than allowed. Prevented by INV-DISPATCH-007 and 008. | - |
| - | A worker paused by a long GC completes after its lease expired, racing the next holder. Prevented by INV-DISPATCH-002 and 011. | - |
| - | A worker is updated five times during a step of six hours, and the run fails though nothing went wrong with it. Prevented by INV-DISPATCH-009. A worker that is killed, or whose deregister and report never arrive, still costs the run a try. | - |
| - | A second worker is started under the name of one that runs. When it stops, it releases the runs of the first, whose steps are then done twice. Prevented by INV-DISPATCH-050. | - |
| - | A step uses up its worker's memory on every try, so no failure of it is ever reported, and the workflow never gives back the machine it rented. Prevented by INV-DISPATCH-051. | - |
| - | A crashing run is reclaimed and reclaimed again in a tight loop, burning all five attempts in minutes. Prevented by INV-DISPATCH-009. | - |
| - | An operator cancels a running run and the worker vanishes: the reaper would requeue it. Prevented by INV-DISPATCH-004. | - |
| - | The control plane is updated and a worker on another machine is not: it fails every run it takes for good, or takes run after run and starts none. Prevented by INV-DISPATCH-075 and 076. | - |
| - | An older database is put back while a worker keeps running: it claims the run it works on once more, under the same attempt number, and does a paid step twice at once. Prevented by INV-DISPATCH-077 for one worker. Runs that another worker held may still be done twice, so stop all workers first. | - |
| - | The worker retries a 400 or 401 completion for a minute and keeps scratch it should have freed. Prevented by INV-DISPATCH-012. | - |
| - | Renewal runs every 30 seconds against a 15 second TTL and the lease lapses during a step. Prevented by INV-DISPATCH-013. | - |
| - | launchd kills the worker before it deregisters, so its runs wait for the reaper TTL. Prevented by INV-DISPATCH-014. | - |
| - | systemd stops the agents and commands of a worker together with it, so their steps fail for good before the worker can hand back its runs. Prevented by INV-DISPATCH-083. | - |
| - | A worker is killed, and its agents go on working and spending beside those of the next attempt, in the same folder. Prevented by INV-DISPATCH-084. | - |
| - | An update fails half way and leaves workers that take no work, or a checkout that is neither the old version nor the new one. Prevented by INV-DISPATCH-058. | - |
| - | A paused schedule fires once more because the ticker read it before the pause. Prevented by INV-DISPATCH-019. | - |
| - | After a weekend outage a schedule fires a stale Friday slot on Monday, or leaves out Monday's because Friday's was too old. Prevented by INV-DISPATCH-020. | - |
| - | A cancel_other schedule starts its new run while the cancelled one is still publishing, and both write to one place. Prevented by INV-DISPATCH-021. | - |
| - | A machine starts with its clock years ahead: every schedule waits for a slot in that year, also when the clock was put right, and all closed history is deleted as too old. Prevented by INV-DISPATCH-057. | - |
| - | A lost lease is found while the clock is years ahead, and the run waits for a retry in that year after the clock was put right. Prevented by INV-DISPATCH-085. A workflow's timer that was started then still ends in that year. | - |
| - | Retention deletes the journal of a run that is still waiting for review. Prevented by INV-DISPATCH-024. | - |
| - | The reply to an agent's answer is lost and the worker sends it again: the operator reads it twice, and the next step no longer finds the agent's own conversation. Prevented by INV-DISPATCH-060. | - |
| - | A laptop sleeps while it answers an operator, wakes after another worker took the run, and adds a second answer. Prevented by INV-DISPATCH-063. | - |
| - | The control plane is away for longer than an answer is tried: the step fails for now with agent_session_unavailable and its cost, and the turn runs again when the step is tried again. | - |
| - | An operator resumes a run twice before a worker takes it, or the agent has no room when it comes to answer: an instruction is lost while it looks answered. Prevented by INV-DISPATCH-062. | - |
| - | An operator who is signed in over plain http opens a page of somebody else, which pauses the queues or adds a program for workers to start through that browser. Prevented by INV-DISPATCH-078. | - |
| - | The database is locked for longer than a write waits, just when a worker with its own service account saves a step it paid for: it is told 401, and gives the step up. Prevented by INV-DISPATCH-079. | - |
| - | A token has leaked, and whoever has it keeps an event stream open after its service account was revoked. Prevented by INV-DISPATCH-080. | - |

## Edge Cases

| ID | Description |
|-----|-------------|
| - | A worker that registered no capabilities can only take runs whose next step needs none. |
| - | A step whose needs are an empty list is treated like a step without needs. |
| - | A queue whose spend_cap_millicents is NULL has no cap; a cap of 0 admits nothing. |
| - | max_concurrency counts only status running, not queued or waiting-human-review runs. |
| - | not_before equal to now is claimable; a resume clears not_before. |
| - | A run requeued with one try left is dead-lettered by the next lease loss, unless it finishes a step first or a step was under way (INV-DISPATCH-051). |
| - | The loser of a race that was stopped in the lost attempt counts as a step it had not finished: it fails too, but the race keeps its winner, which finished before it. |
| - | Renewal exactly at lease_expires_at is refused (the boundary belongs to expiry). |
| - | A completion that both lost its lease and carries cost: refused with conflict, spend recorded once, attempt record closed timed_out. |
| - | A schedule resumed from pause after the catch-up window starts from the next slot after now. |
| - | Manual schedule triggers keep bypassing the overlap policy and the catch-up window. |
| - | Two runs whose ids differ only in case, from before such ids were refused, keep them, and each may be pushed again as a duplicate. |
| - | A pushed runId equal to an existing run of another factory is a conflict, not a duplicate. |
| - | Two days in which nothing was recorded, as when the machine was off, look like a jump of the clock: retention waits for an hour from the first event. |
| - | Retention runs in bounded batches so one sweep never holds the write lock for long. |

## Retention

- docs: All versions retained
- Closed-run history (workflow_journal, workflow_signals, run_activities, run_spans) is kept for [retention] closed_run_history_days (90 by default) after the run reaches a terminal status, then pruned by INV-DISPATCH-024. factory_events, audit_log and spend_entries are kept indefinitely (INV-DISPATCH-025).

## Testing Strategy

## Traceability
Every test that proves an invariant carries a `// @spec INV-DISPATCH-NNN` comment on the line above
its `it(...)`.

Tests run on an in-memory SQLite database, never a mock: application tests with the real migrations, domain
tests with the tables of packages/domains/factory-runs/src/testing.ts. Time is passed in, so expiry, backoff,
catch-up and retention are tested at exact instants. The worker's rules are pure functions, tested alone.
