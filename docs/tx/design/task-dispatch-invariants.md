# Task dispatch invariants

**Kind**: design
**Status**: changing
**Version**: 1

## Problem Definition

Factorify dispatches runs to studio workers the way Temporal dispatches activity tasks: a worker
claims the next queued run under a lease, renews the lease while it works, and completes the run
fenced by its attempt number. A gap analysis against Temporal's task-queue and activity guarantees
found that the server trusts the worker for most limits and that several Temporal invariants are
missing or partial:

- Claim ignores the worker's capabilities, the worker's max_concurrency, the queue's
  max_concurrency and the queue's spend_cap_millicents (execution-repo.ts:189-199); only the global
  daily spend cap and queue status are enforced.
- Fencing is optional: `attempt` is optional on renew and complete (schemas.ts:93, :193), so a call
  without it skips the attempt check. A completion after lease_expires_at is still accepted until the
  reaper runs (queues-andon.ts:407).
- A reclaimed run is claimable again at once, with no backoff, and a failed completion is
  always terminal: there is no retry policy beyond a constant attempt limit (execution-repo.ts:54).
- Attempts leave no durable record: the worker of attempt n is lost when attempt n+1 claims, and
  reclaim emits one aggregate event, not one per run.
- The renew response carries no cancellation flag and the worker ignores the TTL it returns; the
  worker retries non-retryable 4xx completions, misses an abort that arrives before the agent CLI
  starts, drops spend when aborted, skips an operator turn that has only attachments, and can overrun
  launchd's stop timeout on shutdown.
- The schedule ticker reads due schedules outside the firing transaction, so a pause between read
  and fire is ignored; missed slots after downtime fire however old they are; cancel_other cancels
  with no reason, events or propagation.
- A pushed runId that already exists fails as a generic error instead of an idempotent answer; no
  test proves GET use cases are read-only; closed-run history is never pruned.

Run lifecycle, signals, approvals, journal, child runs, cancellation and timeouts are in the
companion design doc durable-execution-invariants, whose run state machine this doc uses.

## Goals

- The control plane, not the worker's goodwill, enforces fencing, lease expiry, capabilities, worker and queue concurrency and queue spend caps at claim, renew and complete.
- Every attempt is recorded with its worker and outcome, lease loss requeues with backoff, and retryable and non-retryable failures are told apart.
- The studio worker follows one tested runtime policy for retries, lease renewal, aborts, spend reporting, workspaces and shutdown.
- Schedules fire once per live slot within a catch-up window, pushes are idempotent, reads never write, and closed history is pruned while immutable logs are kept.

## Architecture

Related design doc: durable-execution-invariants. It defines transitionRun
(packages/domains/factory-runs/src/run-state-machine.ts), requestRunCancel, terminateRun,
pendingCancelRequest (run-cancellation.ts) and timeOutExpiredRuns (run-timeouts.ts). Every status
write in this doc goes through transitionRun so it is conditional and commits with its event.

## Layering
Checks live in domain services under packages/domains/* and in use cases under
packages/application/src/control-plane. apps/control-plane and packages/worker stay thin adapters:
the only app edits are wiring (the maintenance sweep call and the worker consuming the runtime policy).

## Components and owners
- packages/application/src/control-plane/db/execution-repo.ts: claimNextRun applies the claim filters
  in its BEGIN IMMEDIATE transaction; releaseRuns sets not_before from the retry policy, ends a run
  with a pending cancel request as cancelled, closes the attempt record and writes one event per run;
  renewLease moves here from enterprise-repo.ts (INV-DISPATCH-002..009).
- packages/domains/queues/src/control-plane-queues.ts: queueAdmitsClaim(db, queueId, { dayStartIso, perRunCapMillicents }):
  active, running runs below max_concurrency, today's billed spend below spend_cap_millicents
  (INV-DISPATCH-008). With adaptive queues on, below the queue's own limit instead, which
  adjustQueueLimit moves by the rules in adaptive.ts (INV-DISPATCH-032 to 035).
- packages/application/src/control-plane/queue-limit.ts: adaptQueueLimit, called where an attempt
  ends (queues-andon.ts, run-workflow), reads what the attempt says and records the change. overloadSignal says
  which failures are an overload, for the limit and for the queue's pause (INV-DISPATCH-036).
- packages/domains/hosts/src/worker-registry.ts: workerClaimProfile(db, workerId): status, registered
  capabilities, max_concurrency and the number of running leases it holds (INV-DISPATCH-006, 007).
- packages/application/src/control-plane/run-workflow: when a run is left for another worker, what
  its next step needs is kept in factory_runs.required_capabilities; NULL means any worker
  (INV-DISPATCH-006).
- packages/domains/factory-runs/src/run-attempts.ts (new): openAttempt and closeAttempt on
  run_activities, one row per (run, attempt), activity_kind "attempt", idempotency_key
  "<runId>:attempt:<n>" (INV-DISPATCH-003).
- packages/domains/factory-runs/src/retry-policy.ts (new): nextNotBefore(attempts, policy, now) and
  the retry policy type (initialIntervalSec, backoffCoefficient, maxIntervalSec, maxAttempts)
  (INV-DISPATCH-009, 010).
- packages/application/src/control-plane/use-cases/workers.ts and schemas.ts: attempt required on
  renew and complete; the renew response is
  { ok, renewed, leaseTtlSec, leaseExpiresAt, cancelRequested } (INV-DISPATCH-001, 005).
- packages/application/src/control-plane/queues-andon.ts: completeWorkerRun (lease expiry, retryable
  failures, cancel resolution through pendingCancelRequest) and pushBatch (explicit runId
  idempotency) (INV-DISPATCH-010, 011, 022).
- packages/application/src/control-plane/worker-runtime.ts (new): the studio worker's pure runtime
  policy, re-exported from worker.ts: isRetryableStatus, nextRenewDelayMs, shutdownBudget,
  spawnUnlessAborted, abortedAttemptReport, runFolderPath, pendingOperatorTurn
  (INV-DISPATCH-012..018). packages/worker/src/{worker-loop,client,agent-bridge,executors}.ts call it and
  keep no policy of their own.
- packages/domains/factories/src/workflow-schedules.ts and schedule.ts: due recheck inside
  triggerInTx, catch-up window, cancel_other through requestRunCancel (INV-DISPATCH-019..021).
- packages/domains/factory-runs/src/run-retention.ts (new): pruneClosedRunHistory(db, { now,
  retainDays, batchSize }) (INV-DISPATCH-024, 025).
- packages/application/src/control-plane/maintenance.ts (new): sweepControlPlane(deps, now) runs
  reclaim, the durable clock sweep, timeOutExpiredRuns and, once a day, retention.
  apps/control-plane/src/index.ts replaces its reaper body (index.ts:309-342) with one call to it.
- packages/config/src/factorify-config.ts and config-toml.ts: [retries] initial_interval_sec,
  backoff_coefficient, max_interval_sec, max_attempts; [schedules] catch_up_window_sec;
  [retention] closed_run_history_days.

## Already holds (do not rebuild)
- One holder per run, single-winner claim in BEGIN IMMEDIATE
  (packages/application/src/control-plane/db/execution-repo.ts:177-219); test
  apps/control-plane/src/chaos-security.test.ts:139.
- Offline and draining workers cannot claim (execution-repo.ts:179); test chaos-security.test.ts:139.
- Attempts increment on claim and are never reset by reclaim (execution-repo.ts:207, :70-83); tests
  apps/control-plane/src/security-regressions.test.ts:87 and :548.
- A stale attempt cannot renew or complete when it names its attempt (queues-andon.ts:407,
  enterprise-repo.ts:225); test security-regressions.test.ts:548.
- Dead-letter at the attempt limit with last_error max_attempts_exceeded (execution-repo.ts:70-77);
  test security-regressions.test.ts:87.
- A completion that lost its lease records its spend once, and a retried accepted completion counts
  spend once (queues-andon.ts:426-453); tests security-regressions.test.ts:384 and :410.
- The enforced global daily spend cap stops new claims (execution-repo.ts:182-187); test
  security-regressions.test.ts:431.
- Lease TTL clamped on claim and renew (schemas.ts:185-188); tests security-regressions.test.ts:461 and
  packages/application/src/control-plane/use-cases/operations.test.ts:91.
- Schedule overlap policies skip, buffer_one, cancel_other and allow, and one firing per slot
  (packages/domains/factories/src/workflow-schedules.ts:144-176); test
  packages/application/src/control-plane/db/workflow-schedules.test.ts:16.
- Webhook deliveries dedupe on (trigger_id, delivery_key) by unique index (migrations.ts:575-576).
- Batch push limit of 500 and request body 413 (queues-andon.ts:114-119); tests
  security-regressions.test.ts:681 and :949.

## Data Model

## No new tables
Prefer existing columns: attempt records use run_activities, cancel requests use workflow_signals
(durable-execution-invariants), what a run's next step needs is in factory_runs.required_capabilities,
and run events use factory_events.

## New column (additive, nullable)
| Table | Column | Type | Constraints | Added by |
|-------|--------|------|-------------|----------|
| factory_runs | not_before | TEXT | NULL; ISO-8601 UTC; a queued run is claimable only when it is NULL or at or before now | INV-DISPATCH-009 |

The column is added through ensureColumns in
packages/application/src/control-plane/db/migrations.ts by appending ["not_before", "TEXT"] to
FACTORY_RUNS_EXTRA_COLUMNS, and a supporting index
`CREATE INDEX IF NOT EXISTS idx_runs_claimable ON factory_runs(status, not_before)` goes in
POST_MIGRATION_INDEXES. The control-plane factory_runs table has no Drizzle declaration yet (see the
header of packages/domains/factory-runs/src/control-plane-runs.ts), so drizzle-parity.test.ts does
not cover it today; the factory_runs test helper introduced by durable-execution-invariants (slice
DR1a) must include not_before, and when factory_runs gets its Drizzle declaration
that declaration must carry the column. No column
is dropped, renamed or made NOT NULL.

## New values in existing columns (no DDL change)
| Table.column | Value | Meaning |
|--------------|-------|---------|
| run_activities.activity_kind | attempt | One row per claimed attempt (INV-DISPATCH-003) |
| run_activities.status | running, completed, failed, cancelled, timed_out (existing literals) | Attempt outcome; lease loss closes it timed_out |

## JSON shapes (no column)
- WorkerCompleteInputSchema gains `retryable?: boolean` (default false) (INV-DISPATCH-010).
- The renew response gains leaseExpiresAt and cancelRequested (INV-DISPATCH-005).

## Invariants

| ID | Rule | Enforcement | Reference |
|-----|------|-------------|-----------|
| INV-DISPATCH-001 | When a worker renews a lease, completes an attempt, records an activity or awaits a signal, the control plane shall require the attempt number from its claim and shall refuse a request without one with bad_request, changing nothing. (leases) | integration_test | packages/application/src/control-plane/use-cases/workers.test.ts |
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
| INV-DISPATCH-015 | If an attempt's abort signal fires before its agent process is spawned, then the worker runtime shall never spawn it and shall report the attempt as lease lost. (worker-runtime) | integration_test | packages/application/src/control-plane/worker-runtime.test.ts |
| INV-DISPATCH-016 | When an attempt is aborted after it incurred cost, the worker runtime shall still report one completion for that attempt carrying its costMillicents and attempt number, marked retryable when the lease was lost or the worker shut down (so a control plane that still holds the lease requeues the run rather than failing it), and shall treat the expected conflict as final. (worker-runtime) | integration_test | packages/application/src/control-plane/worker-runtime.test.ts |
| INV-DISPATCH-017 | When the worker prepares the folder a run's steps work in, the runtime policy shall key it by run id alone, so a later step or attempt finds the files an earlier one left and no two runs share a folder, and shall refuse an unsafe run id. (worker-runtime) | integration_test | packages/application/src/control-plane/worker-runtime.test.ts |
| INV-DISPATCH-018 | When the latest message of a run is an operator's with attachments and no text, the worker runtime shall treat it as a turn that waits for an answer, and shall not finish the step that asks the agent without giving it one. (worker-runtime) | integration_test | packages/application/src/control-plane/worker-runtime.test.ts |
| INV-DISPATCH-019 | When the scheduler fires a schedule automatically, the control plane shall recheck inside the firing transaction that the schedule still exists, is active and is due (next_run_at at or before now, or a buffered fire with no active runs), and shall create no runs otherwise. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-020 | If a schedule's due slot is older than the catch-up window when the scheduler sees it, then the control plane shall skip that slot (count it in skipped_runs and record a schedule_missed event) and advance next_run_at from now, creating no runs for it. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-021 | When a cancel_other schedule fires while earlier runs are open, the control plane shall cancel them through the run cancellation of durable-execution-invariants (queued runs cancelled, running runs given a cancel request), with reason schedule_overlap and actor system:scheduler, in the firing transaction. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-022 | When a queue push names a runId that already exists, the control plane shall report it as a duplicate and create nothing if the existing run has the same factory and input hash, and shall refuse the whole batch with conflict naming the id otherwise, never failing with a server error. (api-idempotency) | integration_test | packages/application/src/control-plane/queues-andon.test.ts |
| INV-DISPATCH-023 | When any registered use case whose HTTP method is GET runs against a seeded control-plane database, the control plane shall leave every table's rows unchanged. (api-idempotency) | integration_test | packages/application/src/control-plane/use-cases/read-only.test.ts |
| INV-DISPATCH-024 | When retention runs, the control plane shall delete workflow_journal, workflow_signals, run_activities and run_spans rows only for runs in a terminal status whose updated_at is older than the retention period, and shall never delete a row belonging to a non-terminal run. (retention) | integration_test | packages/application/src/control-plane/db/run-retention.test.ts |
| INV-DISPATCH-025 | The control plane shall keep factory_events and audit_log immutable: their triggers reject every UPDATE and DELETE, and retention never targets them. (retention) | integration_test | packages/application/src/control-plane/db/run-retention.test.ts |
| INV-DISPATCH-026 | When a queue push repeats the factory and input of earlier runs without naming a runId, the control plane shall skip it as a duplicate while any of those runs is open, passed or rejected, and shall queue it as a new run when every one of them failed, timed out, or was cancelled or terminated. (api-idempotency) | integration_test | packages/application/src/control-plane/queues-andon.test.ts |
| INV-DISPATCH-027 | When an operator resumes a run from a stage, the control plane shall leave the run in its own queue and that queue's status and failure count unchanged, so a run resumed on a paused queue waits until the queue itself is resumed. (workers) | integration_test | packages/application/src/control-plane/workflow-engine.test.ts |
| INV-DISPATCH-028 | Every slot of an active schedule shall be fired or accounted for: the next slot after a fire shall be the first one after that moment, however close it is; saving a schedule with the timing it already has shall keep its due slot; and a schedule that cannot be fired shall stay due without holding back the others. (schedules) | integration_test | packages/application/src/control-plane/db/workflow-schedules.test.ts |
| INV-DISPATCH-029 | A webhook delivery whose signature covers only its body shall be taken once per trigger, whatever delivery id its headers claim, and one whose signature covers `<delivery id>.<body>` once per delivery id. What a signature covers shall be taken once however it is split into an id and a body, so that a captured delivery cannot be replayed. An operator's test shall not use up a real delivery. (webhooks) | integration_test | packages/application/src/control-plane/db/webhook-triggers.test.ts |
| INV-DISPATCH-030 | If a caller sends an event that records what the control plane itself did (a run's transitions, resets, cancel requests and attempts, or a retention pass), then the control plane shall refuse it: retry limits, execution timeouts and retention are decided by those events. (events) | integration_test | packages/application/src/control-plane/use-cases/operations.test.ts |
| INV-DISPATCH-031 | While a per-run spend cap is enforced, the control plane shall count what the running runs may still spend under it against the daily cap and against their queue's cap when a worker claims, so that runs claimed together cannot pass those caps together; at most the last run claimed can pass one. (workers) | integration_test | packages/application/src/control-plane/run-workflow/spend-caps.test.ts |
| INV-DISPATCH-032 | While queues are adaptive, the control plane shall keep each queue's limit between its min_concurrency (at least 1) and its max_concurrency, whatever runs report and however the bounds change, and shall lease a run only while fewer of the queue's runs than that limit are running. (queues) | integration_test | packages/application/src/control-plane/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-033 | While adaptive queues are switched off, the control plane shall admit runs up to max_concurrency and shall leave every queue's limit, streak, cooldown and last signal as they are. (queues) | integration_test | packages/application/src/control-plane/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-034 | When runs that were claimed before a queue's limit last came down fail with a congestion signal, or any run does within the cooldown, the control plane shall not lower the limit again. (queues) | integration_test | packages/application/src/control-plane/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-035 | When an attempt ends, the control plane shall adjust its queue's limit at most once, in the transaction that ends the attempt, however often its end is reported, and shall not lower it when a run fails with what its child run failed with. (queues) | integration_test | packages/application/src/control-plane/run-workflow/adaptive-queues.test.ts |
| INV-DISPATCH-036 | While queues are adaptive, the control plane shall not count a failed attempt that says the outside is overloaded towards pausing its queue, nor take it for the end of another failure, when its run will be tried again; a run that fails for good shall count. (queues) | integration_test | packages/application/src/control-plane/run-workflow/adaptive-queues.test.ts |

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
| - | A paused schedule fires once more because the ticker read it before the pause. Prevented by INV-DISPATCH-019. | - |
| - | After a weekend outage a schedule fires a stale Friday slot on Monday. Prevented by INV-DISPATCH-020. | - |
| - | Retention deletes the journal of a run that is still waiting for review. Prevented by INV-DISPATCH-024. | - |
| - | Migration risk: not_before is missing on an existing database. ensureColumns is idempotent and the column is nullable, so older rows stay claimable. | - |

## Edge Cases

| ID | Description |
|-----|-------------|
| - | A worker that registered no capabilities can only take runs whose next step needs none. |
| - | A step whose needs are an empty list is treated like a step without needs. |
| - | A queue whose spend_cap_millicents is NULL has no cap; a cap of 0 admits nothing. |
| - | max_concurrency counts only status running, not queued or waiting-human-review runs. |
| - | not_before equal to now is claimable; a resume clears not_before. |
| - | A run requeued at the last allowed attempt is dead-lettered by the next lease loss, as today. |
| - | Renewal exactly at lease_expires_at is refused (the boundary belongs to expiry). |
| - | A completion that both lost its lease and carries cost: refused with conflict, spend recorded once, attempt record closed timed_out. |
| - | A schedule resumed from pause after the catch-up window starts from the next slot after now. |
| - | Manual schedule triggers keep bypassing the overlap policy and the catch-up window (decision recorded). |
| - | A pushed runId equal to an existing run of another factory is a conflict, not a duplicate. |
| - | Retention runs in bounded batches so one sweep never holds the write lock for long. |

## Work Breakdown

- Slice DS1, claim and leases (INV-DISPATCH-001 to 009). Files: packages/application/src/control-plane/db/execution-repo.ts and execution-repo.test.ts (new); db/enterprise-repo.ts (renewWorkerLease removed, callers moved); db/migrations.ts (not_before entry and idx_runs_claimable only); use-cases/workers.ts and use-cases/workers.test.ts (new); schemas.ts (worker input schemas only); packages/domains/queues/src/control-plane-queues.ts; packages/domains/hosts/src/worker-registry.ts; packages/domains/factory-runs/src/run-attempts.ts (new) and retry-policy.ts (new); packages/config ([retries] section only). Depends on durable slice DR1a (transitionRun) and DR1b (pendingCancelRequest). Removes execution-repo.ts from the INV-DUR-004 allowlist.
- Slice DS2, completion and push (INV-DISPATCH-010, 011, 022). Files: packages/application/src/control-plane/queues-andon.ts (pushBatch and completeWorkerRun only; the durable slice DR3 owns spawnChildWorkflow) and queues-andon.test.ts. Depends on DS1 (retry-policy.ts, run-attempts.ts) and durable slices DR1a and DR1b (completion resolves a pending cancel request to cancelled). Removes queues-andon.ts from the INV-DUR-004 allowlist.
- Slice DS3, studio worker runtime policy (INV-DISPATCH-012 to 018). Files: packages/application/src/control-plane/worker-runtime.ts (new) and worker-runtime.test.ts (new), worker.ts (re-exports); packages/worker/src/index.ts, client.ts, agent-bridge.ts and executors.ts consume the policy and keep none of their own. Depends on DS1 for the renew response shape; can start against the documented shape.
- Slice DS4, schedules, maintenance, retention and read-only queries (INV-DISPATCH-019 to 021, 023 to 025). Files: packages/domains/factories/src/workflow-schedules.ts and schedule.ts; packages/application/src/control-plane/db/workflow-schedules.test.ts; packages/domains/factory-runs/src/run-retention.ts (new); packages/application/src/control-plane/db/run-retention.test.ts (new); packages/application/src/control-plane/maintenance.ts (new); apps/control-plane/src/index.ts (reaper body replaced by one sweepControlPlane call); packages/application/src/control-plane/use-cases/read-only.test.ts (new); packages/config ([schedules] and [retention] sections only). Depends on durable slice DR1b (requestRunCancel, timeOutExpiredRuns).

## Retention

- docs: All versions retained
- Closed-run history (workflow_journal, workflow_signals, run_activities, run_spans) is kept for [retention] closed_run_history_days (recommended 90) after the run reaches a terminal status, then pruned by INV-DISPATCH-024. factory_events and audit_log are kept indefinitely (INV-DISPATCH-025).

## Testing Strategy

## Traceability
Every test that proves an invariant carries a `// @spec INV-DISPATCH-NNN` comment on the line above
its `it(...)`, so `tx spec discover` maps it. Several tests may prove one invariant.

## Database
Tests use the real control-plane schema on an in-memory SQLite database, never a mock:
- Application tests (packages/application/src/control-plane/**, which is where most of these
  invariants are proved) call `openSqliteDb(":memory:")` and `runMigrations(db)`, the exact production
  DDL including ensureColumns extras such as not_before.
- Domain tests follow packages/domains/agents/src/agent-sessions.test.ts and
  packages/domains/factory-runs/src/durable-workflow.test.ts (tables from their Drizzle
  definitions) and use the factory_runs helper from packages/domains/factory-runs/src/testing.ts that
  durable slice DR1a adds, never a hand-written column subset.
- Time is injected: claimNextRun, releaseRuns, renewLease, tickDueSchedules and
  pruneClosedRunHistory take `now`, so boundaries (expiry, backoff, catch-up, retention) are tested at
  exact instants.
- worker-runtime.test.ts tests pure functions with injected clocks, abort signals and spawn stubs;
  it needs no database.

## Requirement traceability
| Invariant | Test file | Key assertion |
|-----------|-----------|---------------|
| INV-DISPATCH-001, 005 | packages/application/src/control-plane/use-cases/workers.test.ts | missing attempt is bad_request; renew answer carries TTL, expiry and cancelRequested |
| INV-DISPATCH-002..004, 006..009 | packages/application/src/control-plane/db/execution-repo.test.ts | expiry boundary; attempt rows and per-run events; cancel on reclaim; capability, worker and queue filters; not_before honoured |
| INV-DISPATCH-010, 011, 022, 026 | packages/application/src/control-plane/queues-andon.test.ts | retryable requeue with backoff; late completion refused with spend once; duplicate runId answered; a failed input can be pushed again |
| INV-DISPATCH-012..018 | packages/application/src/control-plane/worker-runtime.test.ts | status table for retries; renew delay at TTL/3; stop budget at or under 19 s; spawn never called after abort; aborted cost reported once; one folder for each run; attachment-only turn pending |
| INV-DISPATCH-019..021 | packages/application/src/control-plane/db/workflow-schedules.test.ts | pause between read and fire creates nothing; stale slot skipped; cancel_other events and requests |
| INV-DISPATCH-023 | packages/application/src/control-plane/use-cases/read-only.test.ts | checksum of every table equal before and after each GET use case |
| INV-DISPATCH-024, 025 | packages/application/src/control-plane/db/run-retention.test.ts | open-run rows survive; old closed-run rows pruned; UPDATE and DELETE on factory_events and audit_log raise |
| INV-DISPATCH-027 | packages/application/src/control-plane/workflow-engine.test.ts | a paused and a draining queue keep their status and failure count; the resumed run stays in its queue |

## Mutation checks
Each slice proves its tests can fail: delete the guard (the capability subset check, the
max_concurrency count, the spend cap comparison, the `lease_expires_at > now` clause, the not_before
filter, the status table in isRetryableStatus, the in-transaction due recheck, the terminal-status
filter in retention), run the named test file, confirm it goes red, then restore. Record the mutation
and the failing test name in the pull request.

## Failure injection
- Two workers claim concurrently against a queue with max_concurrency 1: exactly one gets a job.
- A completion races the reaper at the lease boundary: one of them wins, never both.
- A schedule is paused between tickDueSchedules' read and triggerInTx (simulated by calling the
  trigger after the update): no runs.

## Commands
- `pnpm --filter @tx-agent-kit/application test`, `pnpm --filter @tx-agent-kit/factory-runs test`,
  `pnpm --filter @tx-agent-kit/factories test`, `pnpm --filter @tx-agent-kit/queues test`,
  `pnpm --filter @tx-agent-kit/hosts test`.
- Traceability: `tx spec discover` then `tx spec gaps` must list no INV-DISPATCH id once its slice lands.
