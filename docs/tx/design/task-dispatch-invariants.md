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

Checks live in domain services under packages/domains/* and in use cases under
packages/application/src/control-plane. apps/control-plane and packages/worker are thin adapters.

In packages/application/src/control-plane:
- db/execution-repo.ts: claims a run, renews its lease and releases it, each in one transaction
  (INV-DISPATCH-002 to 009).
- claim-rules.ts: what a claim asks of a worker, which the diagnosis of a run gives as its reasons
  (INV-DISPATCH-006, 007).
- use-cases/workers.ts and schemas.ts: what a worker must send and what it is told (INV-DISPATCH-001, 005).
- queues-andon.ts: completions and pushes (INV-DISPATCH-010, 011, 022, 026, 037).
- queue-limit.ts: what a finished attempt says about its queue's limit, and which failures are an
  overload (INV-DISPATCH-032 to 036).
- run-workflow: when a run is left for another worker, keeps what its next step needs (INV-DISPATCH-006).
- worker-runtime.ts: the worker's rules for retries, renewals, aborts, folders and shutdown, which
  packages/worker follows (INV-DISPATCH-012 to 018).
- maintenance.ts: the periodic work: due schedules, lost leases, clocks, timeouts and retention.

In apps/cli/src/commands, update-here.ts brings a machine to another version (INV-DISPATCH-058).

In packages/domains:
- queues/src/control-plane-queues.ts: whether a queue admits another run, and its adaptive limit, which
  moves by the rules in adaptive.ts (INV-DISPATCH-008, 031 to 035).
- hosts/src/worker-registry.ts: what a worker registered and how many runs it holds (INV-DISPATCH-006, 007).
- factory-runs/src: run-attempts.ts (one record for each attempt), retry-policy.ts (the backoff) and
  run-retention.ts (INV-DISPATCH-003, 009, 010, 024, 025).
- agents/src: the conversations of a run's agents: agent-transcripts.ts (messages and stream items) and
  agent-sessions.ts (INV-DISPATCH-060, 063, 065). A trigger in the application layer's db/migrations.ts closes
  what an attempt left open (INV-DISPATCH-064).
- factories/src/workflow-schedules.ts and schedule.ts (INV-DISPATCH-019 to 021, 028, 038 to 041, 057).

The settings are in the [retry], [schedules] and [retention] sections of config.toml.

## Also held, without an id
- A queued run is claimed by one worker only, and never by one that is offline or draining.
- A run whose last allowed attempt loses its lease fails with max_attempts_exceeded.
- What a completion cost is recorded once, however often it is sent, and also when its lease was lost.
- The enforced global daily spend cap stops new claims.
- A lease's length is kept within bounds, whatever the worker asks for.
- A push takes at most 500 items.

## Data Model

| Table.column | Values | Meaning |
|--------------|--------|---------|
| factory_runs.not_before | ISO-8601 UTC, or NULL | A queued run is claimable only when it is NULL or at or before now (INV-DISPATCH-009) |
| factory_runs.required_capabilities | JSON list, or NULL | What the run's next step needs; NULL means any worker (INV-DISPATCH-006) |
| run_activities.activity_kind | attempt | One row for each claimed attempt; a lost lease closes it timed_out (INV-DISPATCH-003) |
| agent_messages.id | text | The sender's own id, or one made here for a sender without one (INV-DISPATCH-060) |

A completion may say `retryable`, which is false by default (INV-DISPATCH-010).

## Invariants

| ID | Rule | Enforcement | Reference |
|-----|------|-------------|-----------|
| INV-DISPATCH-001 | When a worker renews a lease or completes an attempt, the control plane shall require the attempt number from its claim and shall refuse a request without one with bad_request, changing nothing. (leases) | integration_test | packages/application/src/control-plane/use-cases/workers.test.ts |
| INV-DISPATCH-002 | If a renewal arrives at or after the run's lease_expires_at, then the control plane shall refuse it (renewed false) and leave lease_expires_at unchanged, even when the reaper has not yet reclaimed the run. (leases) | integration_test | packages/application/src/control-plane/db/execution-repo.test.ts |
| INV-DISPATCH-003 | When a run is claimed, the control plane shall open one run_activities attempt record (attempt number, worker id, started_at) in the claim transaction; when that attempt completes, is released or is reclaimed, it shall close the record with its outcome and write one per-run event naming the attempt, the previous worker and the outcome (requeued, dead_lettered, cancelled, passed or failed) in the same transaction. (leases) | integration_test | packages/application/src/control-plane/db/execution-repo.test.ts |
| INV-DISPATCH-004 | When the reaper or a deregistration releases a run that holds a pending cancel request, the control plane shall transition it to cancelled with reason cancel_requested instead of requeueing or dead-lettering it. (leases) | integration_test | packages/application/src/control-plane/db/execution-repo.test.ts |
| INV-DISPATCH-005 | When a lease renewal is answered, the control plane shall return the TTL it granted, the new lease_expires_at and cancelRequested, which is true exactly when the run holds a pending cancel request. (leases) | integration_test | packages/application/src/control-plane/use-cases/workers.test.ts |
| INV-DISPATCH-006 | When a worker claims, the control plane shall never lease it a run whose required_capabilities name one the worker did not register or has no room in, and shall skip that run for the next claimable one; a run that names none may go to any worker that has its workflow. (workers) | integration_test | packages/application/src/control-plane/db/execution-repo.test.ts |
| INV-DISPATCH-007 | If a worker already holds as many running leases as its registered max_concurrency, then the control plane shall return no job to its claim and change nothing. (workers) | integration_test | packages/application/src/control-plane/db/execution-repo.test.ts |
| INV-DISPATCH-008 | When a worker claims, the control plane shall skip every queue that already has max_concurrency running runs or whose billed spend since UTC midnight has reached its spend_cap_millicents, and shall lease from the next eligible queue or return no job. (workers) | integration_test | packages/application/src/control-plane/db/execution-repo.test.ts |
| INV-DISPATCH-009 | When a lease is lost (reclaim, expiry or deregistration) and the run is requeued, the control plane shall set not_before to now plus min(max_interval, initial_interval x coefficient^(attempts - 1)), and claim shall not lease a queued run whose not_before is later than now. (retries) | integration_test | packages/application/src/control-plane/db/execution-repo.test.ts |
| INV-DISPATCH-010 | When a worker completes an attempt with ok false and retryable true and the run's attempts are below max_attempts, the control plane shall requeue the run with the retry backoff and record the failure on the attempt (INV-WF-010 says which attempts count); when retryable is false or absent, or the limit is reached, it shall fail the run at once. (retries) | integration_test | packages/application/src/control-plane/queues-andon.test.ts |
| INV-DISPATCH-011 | If a completion arrives at or after the run's lease_expires_at, then the control plane shall refuse it with conflict, leave the run's status unchanged, and still record the attempt's spend once. (leases) | integration_test | packages/application/src/control-plane/queues-andon.test.ts |
| INV-DISPATCH-012 | When a control-plane call fails, the worker runtime policy shall retry only network errors and HTTP 408, 425, 429 and 5xx, and shall stop at once on every other 4xx status. (worker-runtime) | integration_test | packages/application/src/control-plane/worker-runtime.test.ts |
| INV-DISPATCH-013 | When a renewal grants a TTL, the worker runtime policy shall schedule the next renewal no later than one third of the granted TTL, whatever interval is configured. (worker-runtime) | integration_test | packages/application/src/control-plane/worker-runtime.test.ts |
| INV-DISPATCH-014 | When the worker stops, the runtime policy shall bound drain wait, abort wait and the deregister call so their sum plus a one second margin stays within the service manager's stop timeout (launchd's 20 seconds by default). (worker-runtime) | integration_test | packages/application/src/control-plane/worker-runtime.test.ts |
| INV-DISPATCH-015 | If an attempt's abort signal fires before its agent process is spawned, then the worker runtime shall never spawn it and shall report the attempt as lease lost. (worker-runtime) | integration_test | packages/providers/core/src/process.test.ts |
| INV-DISPATCH-016 | When an attempt ends with spend the control plane has not heard of, the worker runtime shall report it with the attempt number, once for each step that owes it, in a completion that is marked retryable unless the run was cancelled, so that a control plane that still holds the lease tries the run again while it has attempts left. What could not be reported, because the worker was killed or the control plane did not answer, it shall tell when it next starts. A conflict is final, since the spend is recorded all the same. (worker-runtime) | integration_test | packages/worker/src/create-worker.test.ts |
| INV-DISPATCH-017 | When the worker prepares the folder a run's steps work in, the runtime policy shall key it by run id alone, so a later step or attempt finds the files an earlier one left and no two runs share a folder, and shall refuse an unsafe run id. (worker-runtime) | integration_test | packages/application/src/control-plane/worker-runtime.test.ts |
| INV-DISPATCH-018 | When a step asks its agent and the latest message of that step's conversations is an operator's that waits for an answer, with text or with attachments alone, the worker runtime shall have that message answered, once, in place of one of the step's own questions, and shall leave the messages for other steps alone. (worker-runtime) | integration_test | packages/worker/src/step-host.test.ts |
| INV-DISPATCH-019 | When the scheduler fires a schedule automatically, the control plane shall recheck inside the firing transaction that the schedule still exists, is active and is due (next_run_at at or before now, or a buffered fire with no active runs), and shall create no runs otherwise. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-020 | When slots of an active schedule are due, the control plane shall take the latest and skip it only if that slot itself is older than the catch-up window, and shall count every earlier one in skipped_runs (at most 1,000 at a time). It shall record what it did (as schedule_missed when the latest was too old) in the transaction that sets next_run_at to the first slot after now that it has not fired yet. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-021 | When a cancel_other schedule fires while earlier runs are open, the control plane shall cancel them through the run cancellation of durable-execution-invariants (queued runs cancelled, running runs given a cancel request), with reason schedule_overlap and actor system:scheduler, in the firing transaction, and shall create the new runs only once none of the earlier ones is open. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-022 | When a queue push names a runId that already exists, the control plane shall report it as a duplicate and create nothing if the existing run has the same factory, input hash and, when the push names an arm, that arm, and shall refuse the whole batch with conflict naming the id otherwise, never failing with a server error. (api-idempotency) | integration_test | packages/application/src/control-plane/queues-andon.test.ts |
| INV-DISPATCH-023 | When any registered use case whose HTTP method is GET runs against a seeded control-plane database, the control plane shall leave every table's rows unchanged and shall answer it while another connection holds the database's write lock. (api-idempotency) | integration_test | packages/application/src/control-plane/use-cases/read-only.test.ts |
| INV-DISPATCH-024 | When retention runs, the control plane shall delete workflow_journal, workflow_signals, run_activities and run_spans rows only for runs in a terminal status whose updated_at is older than the retention period, and shall never delete a row belonging to a non-terminal run. (retention) | integration_test | packages/application/src/control-plane/db/run-retention.test.ts |
| INV-DISPATCH-025 | The control plane shall keep factory_events, audit_log and spend_entries immutable: their triggers reject every UPDATE and DELETE, and retention never targets them. A correction of what was spent shall be a new row. (retention) | integration_test | packages/application/src/control-plane/db/run-retention.test.ts |
| INV-DISPATCH-026 | When a queue push repeats the factory and input of earlier runs without naming a runId, the control plane shall skip it as a duplicate while any of those runs is open, passed or rejected, and shall queue it as a new run when every one of them failed, timed out, or was cancelled or terminated. When the push names an arm, only the runs of that arm shall count, so that the same input can be made once with each arm. (api-idempotency) | integration_test | packages/application/src/control-plane/queues-andon.test.ts |
| INV-DISPATCH-027 | When an operator resumes a run from a stage, the control plane shall leave the run in its own queue and that queue's status and failure count unchanged, so a run resumed on a paused queue waits until the queue itself is resumed. (workers) | integration_test | packages/application/src/control-plane/workflow-engine.test.ts |
| INV-DISPATCH-028 | Every slot of an active schedule shall be fired, buffered or counted in skipped_runs. A schedule shall hold one buffered slot at most, count a further one, and drop the one it holds neither for a run started by hand nor for a slot that falls due, except that under cancel_other the newer slot takes its place and it is counted; saving it with the timing it already has shall keep its due slot; and one that cannot be fired shall stay due without holding back the others. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-029 | When a signed webhook delivery arrives, the control plane shall take it once per trigger. It is a duplicate when what its signature covers was taken before, however that is split into an id and a body, so that a captured delivery cannot be replayed under another id. It is also a duplicate when its delivery id was taken before, whatever its body, so that a sender that changes a body and tries again makes no second run. One body shall be taken again for each new delivery id when the signature covers `<delivery id>.<body>`. An operator's test shall not use up a real delivery. (webhooks) | integration_test | packages/application/src/control-plane/db/webhook-triggers.test.ts |
| INV-DISPATCH-030 | If a caller sends an event that records what the control plane itself did (a run's transitions, resets, cancel requests and attempts, or a retention pass), then the control plane shall refuse it: retry limits, execution timeouts and retention are decided by those events. (events) | integration_test | packages/application/src/control-plane/use-cases/operations.test.ts |
| INV-DISPATCH-031 | While a per-run spend cap is enforced, the control plane shall count what the running runs may still spend under it against the daily cap and against their queue's cap when a worker claims, so that runs claimed together cannot pass those caps together; at most the last run claimed can pass one. (workers) | integration_test | packages/application/src/control-plane/run-workflow/spend-caps.test.ts |
| INV-DISPATCH-032 | While queues are adaptive, the control plane shall keep each queue's limit between its min_concurrency (at least 1) and its max_concurrency, whatever runs report and however the bounds change, and shall lease a run only while fewer of the queue's runs than that limit are running. (queues) | integration_test | packages/application/src/control-plane/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-033 | While adaptive queues are switched off, the control plane shall admit runs up to max_concurrency and shall leave every queue's limit, streak, cooldown and last signal as they are. (queues) | integration_test | packages/application/src/control-plane/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-034 | When runs that were claimed before a queue's limit last came down fail with a congestion signal, or any run does within the cooldown, the control plane shall not lower the limit again. (queues) | integration_test | packages/application/src/control-plane/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-035 | When an attempt ends, the control plane shall adjust its queue's limit at most once, in the transaction that ends the attempt, however often its end is reported, and shall not lower it when a run fails with what its child run failed with. (queues) | integration_test | packages/application/src/control-plane/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-036 | While queues are adaptive, the control plane shall not count a failed attempt that says the outside is overloaded towards slowing its queue (INV-DISPATCH-037), nor take it for the end of another failure, when its run will be tried again; a run that fails for good shall count. (queues) | integration_test | packages/application/src/control-plane/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-037 | When the same failure ends andon_consecutive_failures attempts of a queue in a row, the control plane shall raise an alert and lease one run of that queue at a time until one passes or fails otherwise, and shall leave the queue active: only an operator pauses a queue, and a failure ends its own run alone. (queues) | integration_test | packages/application/src/control-plane/queues-andon.test.ts |
| INV-DISPATCH-038 | A schedule's slots shall be the clock times of its own time zone, UTC when it names none, whatever the time zone of the machine. (schedules) | integration_test | packages/domains/factories/src/schedule.test.ts |
| INV-DISPATCH-039 | On the day the clocks go forward, a slot in the missing hour shall be fired once, after the change. On the day they go back, a schedule that runs in every hour shall be fired in both passes of the repeated hour, and any other once, in the first. (schedules) | integration_test | packages/domains/factories/src/schedule.test.ts |
| INV-DISPATCH-040 | When a schedule is due while a run it started is open, one that sleeps or waits for a person included, the control plane shall count the slot as skipped under skip, keep it waiting under buffer_one until no run of the schedule is open, and start its runs at once under allow. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-041 | While a schedule is paused the control plane shall fire none of its slots. When it is resumed, the next to fire shall be the first slot after that moment; those in between, and one that was waiting when it was paused, shall be neither fired nor counted. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-042 | When two control planes have one database open, each slot of a schedule shall be fired once and each run leased to one worker at a time. (schedules) | integration_test | packages/application/src/control-plane/maintenance.test.ts |
| INV-DISPATCH-057 | When the next slot of an active schedule lies later than its first slot after now, as after a clock that was ahead was put right, the control plane shall put it back to that slot, or to the first one after it that it has not fired yet. After a clock that was ahead by less than an hour it shall leave the next slot where it is, so that a slot that was skipped or held back meanwhile is not decided on again. When the clock has jumped ahead by two days or more, retention shall delete nothing for an hour, and a retention pass dated later than now shall not hold up the next. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-058 | When Factorify is updated without --now, no service shall be restarted until every worker that is to be restarted has been drained and holds no run and, when a control plane is to be restarted, its database has been copied. When a step before the first restart fails or is stopped, those workers shall take work again, the checkout shall be put back, and nothing shall have been restarted. (updates) | integration_test | apps/cli/src/commands/update.test.ts |
| INV-DISPATCH-060 | When a worker sends a message of a conversation again with the id it gave it the first time, the control plane shall keep it once and answer with the message it stored. An id that a message of another run or conversation has shall be refused as a conflict. (transcripts) | integration_test | packages/domains/agents/src/agent-transcripts.test.ts |
| INV-DISPATCH-061 | When an agent has answered, the worker shall try to store the answer in its session for as long as it tries to save a step's outcome, and shall not finish the step with an answer that is not stored: it shall hand the step back with the turn's cost, to be tried again while the control plane cannot be reached, and for good when the control plane refused the answer. (worker-runtime) | integration_test | packages/worker/src/step-host.test.ts |
| INV-DISPATCH-062 | When a step answers its operator, the worker shall give the agent every message the operator wrote in that conversation since its last answer, in order; a turn that failed for now shall not count as an answer. (worker-runtime) | integration_test | packages/worker/src/step-host.test.ts |
| INV-DISPATCH-063 | When a worker names the attempt it writes for and no longer holds the run's lease for it, the control plane shall refuse its message, stream item or session with conflict and store nothing. (transcripts) | integration_test | packages/domains/agents/src/agent-transcripts.test.ts |
| INV-DISPATCH-064 | When an attempt ends, however it ends, the control plane shall mark every transcript item the attempt left in progress as failed and cut short, and shall leave no session of the run active; a session that a person resumes after that shall stay active. (transcripts) | integration_test | packages/application/src/control-plane/run-workflow/transcripts.test.ts |
| INV-DISPATCH-065 | When a run's workflow has returned while the last message of a step is an operator's without an answer, the control plane shall close that message with a note that the run ended first; a run whose workflow failed keeps it, since a resume may still answer it. (transcripts) | integration_test | packages/application/src/control-plane/run-workflow/transcripts.test.ts |
| INV-DISPATCH-066 | While an agent's turn runs, the worker shall post its events one at a time and in order, and shall start none after the turn's final message; the step's result shall not depend on whether they arrived. (worker-runtime) | integration_test | packages/worker/src/agent-bridge.test.ts |

## Failure Modes

| ID | Description | Mitigation |
|-----|-------------|------------|
| - | A step that needs a GPU is leased to a CPU worker and fails or burns paid calls. Prevented by INV-DISPATCH-006. | - |
| - | A worker that over-polls, or a queue with a spend cap, takes more runs than allowed. Prevented by INV-DISPATCH-007 and 008. | - |
| - | A worker paused by a long GC completes after its lease expired, racing the next holder. Prevented by INV-DISPATCH-002 and 011. | - |
| - | A crashing run is reclaimed and reclaimed again in a tight loop, burning all five attempts in minutes. Prevented by INV-DISPATCH-009. | - |
| - | An operator cancels a running run and the worker vanishes: the reaper would requeue it. Prevented by INV-DISPATCH-004. | - |
| - | The worker retries a 400 or 401 completion for a minute and keeps scratch it should have freed. Prevented by INV-DISPATCH-012. | - |
| - | Renewal runs every 30 seconds against a 15 second TTL and the lease lapses during a step. Prevented by INV-DISPATCH-013. | - |
| - | launchd kills the worker before it deregisters, so its runs wait for the reaper TTL. Prevented by INV-DISPATCH-014. | - |
| - | An update fails half way and leaves workers that take no work, or a checkout that is neither the old version nor the new one. Prevented by INV-DISPATCH-058. | - |
| - | A paused schedule fires once more because the ticker read it before the pause. Prevented by INV-DISPATCH-019. | - |
| - | After a weekend outage a schedule fires a stale Friday slot on Monday, or leaves out Monday's because Friday's was too old. Prevented by INV-DISPATCH-020. | - |
| - | A cancel_other schedule starts its new run while the cancelled one is still publishing, and both write to one place. Prevented by INV-DISPATCH-021. | - |
| - | A machine starts with its clock years ahead: every schedule waits for a slot in that year, also when the clock was put right, and all closed history is deleted as too old. Prevented by INV-DISPATCH-057. | - |
| - | Retention deletes the journal of a run that is still waiting for review. Prevented by INV-DISPATCH-024. | - |
| - | The reply to an agent's answer is lost and the worker sends it again: the operator reads it twice, and the next step no longer finds the agent's own conversation. Prevented by INV-DISPATCH-060. | - |
| - | A laptop sleeps while it answers an operator, wakes after another worker took the run, and adds a second answer. Prevented by INV-DISPATCH-063. | - |
| - | The control plane is away for longer than an answer is tried: the step fails for now with agent_session_unavailable and its cost, and the turn runs again when the step is tried again. | - |
| - | An operator resumes a run twice before a worker takes it, or the agent has no room when it comes to answer: an instruction is lost while it looks answered. Prevented by INV-DISPATCH-062. | - |

## Edge Cases

| ID | Description |
|-----|-------------|
| - | A worker that registered no capabilities can only take runs whose next step needs none. |
| - | A step whose needs are an empty list is treated like a step without needs. |
| - | A queue whose spend_cap_millicents is NULL has no cap; a cap of 0 admits nothing. |
| - | max_concurrency counts only status running, not queued or waiting-human-review runs. |
| - | not_before equal to now is claimable; a resume clears not_before. |
| - | A run requeued at the last allowed attempt is dead-lettered by the next lease loss. |
| - | Renewal exactly at lease_expires_at is refused (the boundary belongs to expiry). |
| - | A completion that both lost its lease and carries cost: refused with conflict, spend recorded once, attempt record closed timed_out. |
| - | A schedule resumed from pause after the catch-up window starts from the next slot after now. |
| - | Manual schedule triggers keep bypassing the overlap policy and the catch-up window. |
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
