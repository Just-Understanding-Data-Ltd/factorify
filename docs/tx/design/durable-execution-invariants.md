# Durable execution invariants

**Kind**: design
**Status**: changing
**Version**: 1

## Problem Definition

Factorify runs factories as durable runs, modelled on Temporal: a run row in factory_runs, steps
carried out by studio workers under leases, a workflow journal, durable signals, human approval gates,
child runs and durable clocks. A gap analysis against Temporal's durable-execution guarantees
(classification: 45 catalogue items, 4 enforced and tested, 26 partial, 12 missing, 3 not applicable)
found that the run lifecycle has no declared state machine, terminal states are not final, state
transitions and their events commit separately, there is no cancellation or termination, the
journal is mutable, signals have no request id or defined order, and child runs are not settled or
closed with their parent.

Concrete failures today:
- An approval decision moves a run that was cancelled meanwhile to passed or queued
  (settleRunVerdict in control-plane-runs.ts has no status guard).
- A crash between commit and emit loses the run_passed, run_claimed or run_resumed event, because
  every use case emits after its transaction.
- An approval rewind re-queues the run but leaves the rewound steps' journal results in place, so a
  replayed step returns the stale result.
- The journal is last-writer-wins: two concurrent executions overwrite each other's result.
- Signals sent to a finished run are accepted and buffered forever; two signals in the same
  millisecond have no defined order.
- A child that ends by approval, cancel or dead-letter never settles its parent's child_workflow
  activity, and a parent that finishes leaves its children running.
- Resume reads the factory as it is now, so a factory edit changes the path of in-flight runs,
  and an unknown fromStage is queued without complaint.

This document covers the run lifecycle, journal, signals, approvals, child runs, cancellation,
termination, timeouts and reset. Task dispatch (claim, leases, retries, workers, schedules, API
idempotency, retention) is in the companion design doc task-dispatch-invariants.

## Goals

- Every factory_runs status change goes through one declared state machine, commits with its event, and leaves terminal states only through a recorded reset.
- Runs can be cancelled, terminated and timed out, and the outcome reaches their child runs and activities.
- The journal, signals and approval gates are first-writer-wins, ordered, deduplicated and bounded.
- Each run is pinned to its factory definition, and each child is settled exactly once and closed with its parent.

## Architecture

Related design doc: task-dispatch-invariants (claim, leases, retries, workers, schedules, API
idempotency, retention). The two docs share the run state machine defined here.

## Layering
Checks live in domain services under packages/domains/* and in use cases under
packages/application/src/control-plane. App routes (apps/control-plane, packages/worker) stay thin
adapters and own no invariant.

## Components and owners
- packages/domains/factory-runs/src/run-state-machine.ts (new): RUN_STATUSES, TERMINAL_RUN_STATUSES,
  the transition table, and
  `transitionRun(db, { runId, from: ReadonlyArray<RunStatus>, to: RunStatus, kind, actor, reason?, set?, at })`
  which runs `UPDATE factory_runs SET status = :to, ... WHERE id = :runId AND status IN (:from)`, returns
  `{ ok: true, fromStatus } | { ok: false, currentStatus }`, and on success appends the run event row
  (makeFactoryEventLog(tx).record) in the same transaction. The event bus announcement stays after
  commit. Owns INV-DUR-001..004. Transition table:
    queued -> running | cancelled | terminated | timed_out
    running -> queued | passed | failed | waiting-human-review | sleeping | cancelled | terminated | timed_out
    sleeping | paused -> queued | cancelled | terminated | timed_out
    waiting-human-review -> rejected | queued (approved, rewind, or another wait answered) | cancelled | terminated | timed_out
    passed | failed | rejected | cancelled | terminated | timed_out -> queued only with kind = "reset"
- packages/domains/factory-runs/src/control-plane-runs.ts: settleRunVerdict, markRunPassed,
  holdRunForReview, wakeHeldRun, wakeSleepingRun, cancelActiveRuns and insertQueuedRootRun call
  transitionRun or pin the definition (INV-DUR-002, INV-DUR-006).
- packages/domains/factory-runs/src/run-version-pin.ts (new): pinRunManifest adds
  { factoryVersion, workflow: { name, version } } to a new run's manifest_json;
  pinnedWorkflow(manifestJson) reads the workflow back (INV-DUR-006).
- packages/domains/factory-runs/src/run-cancellation.ts (new): requestRunCancel, terminateRun,
  pendingCancelRequest (INV-DUR-007..009). A cancel request on a running run is a workflow_signals row
  with the reserved name "__cancel", status delivered, sender = actor, note = reason; user signals may
  not use the "__" prefix.
- packages/domains/factory-runs/src/run-timeouts.ts (new): timeOutExpiredRuns(db, { now, batchSize }), over each run's own execution_timeout_sec
  (INV-DUR-010). The task-dispatch maintenance sweep calls it.
- packages/domains/factory-runs/src/durable-workflow.ts (signals and clocks), approval-gates.ts
  (reviews), run-entries.ts (the journal) and run-reset.ts (what going back forgets):
  INV-DUR-011..021.
- packages/domains/factory-runs/src/run-hierarchy.ts: spawnChildRun (the transactional body moved out
  of queues-andon.ts spawnChildWorkflow), settleChildActivity, applyParentClosePolicy, upsertActivity
  (INV-DUR-022..028).
- packages/application/src/control-plane/workflow-engine.ts: resumeRunFromStage validates the target
  against the steps in the run's journal and records the reset in its transaction (INV-DUR-005).
- packages/application/src/control-plane/use-cases/run-control.ts (new): runs.cancel
  (POST /v1/runs/:runId/cancel) and runs.terminate (POST /v1/runs/:runId/terminate), operator auth,
  registered in use-cases/index.ts.
- packages/application/src/control-plane/use-cases/workflow-signals.ts: passes requestId and fences
  awaitSignal to the lease holder (INV-DUR-013, INV-DUR-014).
- packages/application/src/control-plane/use-cases/runs.ts: recordRunActivity fencing (INV-DUR-028)
  and resumeRun no longer emits run_resumed itself (the transition does).
- packages/config/src/factorify-config.ts and config-toml.ts: a [runs] section (
  max_children_per_run, max_open_signals_per_run, signal_payload_max_bytes).

## Already holds (do not rebuild)
- Run ids are unique: PK factory_runs.id (packages/application/src/control-plane/db/migrations.ts:53);
  a repeated child id is a 409 (queues-andon.ts:252-253, test apps/control-plane/src/security-regressions.test.ts:771).
- Attempt counter is monotonic and never reset by a reclaim: claim increments
  (packages/application/src/control-plane/db/execution-repo.ts:207), release leaves attempts alone
  (execution-repo.ts:70-83); tests security-regressions.test.ts:87 and :548.
- One holder per run: claimNextRun in BEGIN IMMEDIATE (execution-repo.ts:177-219); test
  apps/control-plane/src/chaos-security.test.ts:139.
- A signal is durable before it is acknowledged and is buffered until awaited (durable-workflow.ts:384-436);
  tests packages/domains/factory-runs/src/durable-workflow.test.ts:158 and use-cases/runs.test.ts:129.
- One pending gate per run and gate id: unique partial index idx_approvals_pending_unique
  (migrations.ts:326-327); test durable-workflow.test.ts:224. A resolved gate refuses a second answer
  (durable-workflow.ts:147-149); test durable-workflow.test.ts:328.
- factory_events rejects UPDATE and DELETE by trigger (migrations.ts:350-355); its test is added by
  task-dispatch INV-DISPATCH-025.

## Data Model

## No new tables
Prefer existing columns. Everything below reuses factory_runs, factory_events, workflow_signals,
workflow_journal, approval_gates and run_activities.

## New column (additive, nullable)
| Table | Column | Type | Constraints | Added by |
|-------|--------|------|-------------|----------|
| workflow_signals | request_id | TEXT | NULL; unique partial index idx_workflow_signals_request ON workflow_signals(run_id, request_id) WHERE request_id IS NOT NULL | INV-DUR-013 |

The column is added through ensureColumns in
packages/application/src/control-plane/db/migrations.ts: a new WORKFLOW_SIGNALS_EXTRA_COLUMNS list
[["request_id", "TEXT"]] and an `ensureColumns(db, "workflow_signals", ...)` call in runMigrations. The
index goes in POST_MIGRATION_INDEXES so it is created after the column exists. The Drizzle declaration
in packages/domains/factory-runs/src/schema.ts (workflowSignals) gains
`request_id: text("request_id")` and
`uniqueIndex("idx_workflow_signals_request").on(t.run_id, t.request_id).where(sql\`request_id IS NOT NULL\`)`,
so packages/application/src/control-plane/db/drizzle-parity.test.ts keeps passing. No column is
dropped, renamed or made NOT NULL.

## New values in existing TEXT columns (no DDL change)
| Table.column | New values | Meaning |
|--------------|------------|---------|
| factory_runs.status | terminated, timed_out | Termination (INV-DUR-009) and run timeout (INV-DUR-010) |
| workflow_signals.signal_name | __cancel (reserved) | A pending cancel request on a running run (INV-DUR-007) |
| workflow_journal.status | invalidated, retired | A forgotten result kept for history (INV-DUR-020); a clock whose run stopped sleeping (INV-DUR-021) |
| run_activities.status | cancelled (existing literal) | Set by propagation (INV-DUR-008) |

workflow_signals.status keeps its Drizzle enum (waiting, delivered, consumed, timed_out): the cancel
request uses delivered, and a request consumed by the transition to cancelled uses consumed.

## manifest_json keys (no column)
- factoryVersion, workflow { name, version }: written at creation by every creator (push, schedule,
  webhook, child spawn) through pinRunManifest (INV-DUR-006).
- parentClosePolicy on a child run: terminate | request_cancel | abandon (INV-DUR-026).

## Event rows (factory_events, existing table)
Each transition writes one event with payload { fromStatus, toStatus, kind, attempt, reason? }.
A reset writes run_reset with { fromStatus, fromStage, toStage, mode, invalidatedJournalKeys, replacedWork, actor }.
New event types (run_cancel_requested, run_cancelled, run_terminated, run_timed_out, run_reset,
run_transitioned) are additive to FactoryEventTypeSchema; INSTRUMENTATION_SCHEMA_VERSION stays 1.0.0
because consumers already tolerate new types.

## Invariants

| ID | Rule | Enforcement | Reference |
|-----|------|-------------|-----------|
| INV-DUR-001 | When any code path changes factory_runs.status, the control plane shall perform the change through transitionRun as an UPDATE conditional on the expected prior statuses in the declared transition table, and shall return a conflict and leave the row unchanged when the run is in any other status (illegal transitions and concurrent writers are rejected, never last-writer-wins). (run-lifecycle) | integration_test | packages/domains/factory-runs/src/run-state-machine.test.ts |
| INV-DUR-002 | While a run is in a terminal status (passed, failed, rejected, cancelled, terminated, timed_out), the control plane shall refuse every run-row write other than a reset: settleRunVerdict, markRunPassed, holdRunForReview, wakeHeldRun and wakeSleepingRun change nothing and report a conflict. (run-lifecycle) | integration_test | packages/domains/factory-runs/src/run-state-machine.test.ts |
| INV-DUR-003 | When transitionRun commits a status change, the control plane shall have inserted exactly one factory_events row for that transition (fromStatus, toStatus, kind, attempt, actor) in the same transaction, so a rolled-back transition leaves no event and a committed one always has its event; a run's events read in append order match the order of its transitions. (run-lifecycle) | integration_test | packages/domains/factory-runs/src/run-state-machine.test.ts |
| INV-DUR-004 | The codebase shall contain no SQL or Drizzle write to factory_runs.status outside packages/domains/factory-runs/src/run-state-machine.ts, apart from an allowlist that starts with today's writers and only shrinks. (run-lifecycle) | linter | packages/domains/factory-runs/src/run-status-writers.test.ts |
| INV-DUR-005 | When an operator resumes a run, the control plane shall refuse a named step that the run's journal does not have with bad_request and write nothing, and otherwise shall, in the same transaction as the reset to queued, record a run_reset event naming the previous status, previous step, target step, mode, actor and the journal keys it invalidated; a resume that names no step shall go back to the entries that failed and to nothing else. (run-lifecycle) | integration_test | packages/application/src/control-plane/workflow-engine.test.ts |
| INV-DUR-006 | When a run is created (queue push, schedule, webhook or child spawn), the control plane shall store the factory version and the name and version of the factory's workflow in its manifest_json, and claims, resumes and rewinds shall keep the run to that workflow even after the factory names another. (run-lifecycle) | integration_test | packages/domains/factory-runs/src/run-version-pin.test.ts |
| INV-DUR-007 | When an operator cancels a run that is queued, sleeping, paused or waiting-human-review, the control plane shall transition it to cancelled at once; when the run is running, it shall record one durable cancel request (a delivered __cancel signal with actor and reason) and leave the lease in place, and a later completion of that attempt shall end the run cancelled, not passed or failed; signals sent by clients may not use the reserved __ prefix. (cancellation) | integration_test | packages/domains/factory-runs/src/run-cancellation.test.ts |
| INV-DUR-008 | When a run is cancelled or terminated, the control plane shall, in the same transaction, mark its scheduled and running run_activities cancelled and request cancellation of every open child run, recursively to MAX_WORKFLOW_DEPTH. (cancellation) | integration_test | packages/domains/factory-runs/src/run-cancellation.test.ts |
| INV-DUR-009 | When an operator terminates a run that is not terminal, the control plane shall transition it to terminated immediately, clear its lease, and record the reason and actor in the run event and the audit log; a later completion from the former holder shall be refused with conflict while its spend is still recorded once. (cancellation) | integration_test | packages/domains/factory-runs/src/run-cancellation.test.ts |
| INV-DUR-010 | When the maintenance sweep runs, the control plane shall transition to timed_out, clear the lease of, and apply the cancellation propagation of INV-DUR-008 to every open run (queued, running, sleeping, paused or waiting-human-review) whose opt-in execution timeout (factory_runs.execution_timeout_sec, set by executionTimeoutSec on queue push or child spawn) has passed since its creation or latest reset, with reason execution_timeout. As with Temporal's WorkflowExecutionTimeout, a run without one is never timed out, however long it waits; a stuck attempt is caught instead when its lease expires and the reaper releases it. (timeouts) | integration_test | packages/domains/factory-runs/src/run-timeouts.test.ts |
| INV-DUR-011 | If a signal is sent to, or awaited on, a run in a terminal status, then the control plane shall refuse it with conflict and write no workflow_signals row; when a run reaches a terminal status, its waiting signals shall be marked timed_out. (signals) | integration_test | packages/domains/factory-runs/src/durable-signals.test.ts |
| INV-DUR-012 | When a run has several delivered, unconsumed signals of one name, awaitSignal shall consume them in the order they were sent, ordered by created_at and then insertion order (rowid), including signals sent within the same millisecond. (signals) | integration_test | packages/domains/factory-runs/src/durable-signals.test.ts |
| INV-DUR-013 | When a signal names a requestId that the run already holds, the control plane shall return the original signal and write nothing, and the unique index on (run_id, request_id) shall make a second row impossible. (signals) | integration_test | packages/domains/factory-runs/src/durable-signals.test.ts |
| INV-DUR-014 | When a worker awaits a signal, the control plane shall accept it only from the worker that holds the run's unexpired lease and names the run's current attempt (a lease past lease_expires_at is not held, even before the reaper releases the run), and shall refuse any other caller with conflict without consuming a signal. (signals) | integration_test | packages/application/src/control-plane/use-cases/workflow-signals.test.ts |
| INV-DUR-015 | If a signal's payload exceeds the configured maximum size, or the run already holds the configured maximum of open (waiting or delivered) signals, then the control plane shall refuse the signal with payload_too_large and store nothing. (signals) | integration_test | packages/domains/factory-runs/src/durable-signals.test.ts |
| INV-DUR-016 | When an approval gate is entered, the control plane shall accept it only for a run in running status and shall refuse a run in any other status with conflict, creating no gate and no waiter. (approvals) | integration_test | packages/domains/factory-runs/src/durable-approvals.test.ts |
| INV-DUR-017 | When a reviewer decides a pending gate whose run is no longer waiting-human-review, the control plane shall mark the gate superseded, refuse the decision with conflict, and leave the run and annotations unchanged; when a run that waits for several things moves on because one was answered, its other pending gates shall be superseded in the same transaction, and a review the workflow still needs shall get a new gate. (approvals) | integration_test | packages/domains/factory-runs/src/durable-approvals.test.ts |
| INV-DUR-018 | When a reviewer rewinds a run, the control plane shall refuse a rewindToStage that names no step in the run's journal with bad_request and change nothing, and otherwise shall forget that step and every entry that started after it finished in the same transaction, as resume does. (approvals) | integration_test | packages/domains/factory-runs/src/durable-approvals.test.ts |
| INV-DUR-019 | When a journal entry that has finished is finished again, the control plane shall keep the first result_json unchanged and answer with the stored one, so concurrent or repeated executions never overwrite a journalled result. (journal) | integration_test | packages/domains/factory-runs/src/durable-journal.test.ts |
| INV-DUR-020 | When entries are forgotten (resume or rewind), the control plane shall mark their journal rows invalidated and keep them, re-keyed so the original idempotency key is free, and a replay shall ignore invalidated rows; no code path other than retention shall DELETE from workflow_journal. (journal) | integration_test | packages/domains/factory-runs/src/durable-journal.test.ts |
| INV-DUR-021 | When the clock sweep runs at an injected time now, it shall finish only the timers whose wake_at is at or before now, and shall wake a run only when it was put down for that timer; a due clock whose run no longer waits for it shall be marked so that it is not scanned again. (journal) | integration_test | packages/domains/factory-runs/src/durable-journal.test.ts |
| INV-DUR-022 | If spawning a child would exceed MAX_WORKFLOW_DEPTH or the configured maximum number of children per parent run, then the control plane shall refuse the spawn with bad_request and create no run and no activity. (child-runs) | integration_test | packages/domains/factory-runs/src/child-runs.test.ts |
| INV-DUR-023 | If a child is spawned under a parent run that is in a terminal status, then the control plane shall refuse it with conflict and create nothing. (child-runs) | integration_test | packages/domains/factory-runs/src/child-runs.test.ts |
| INV-DUR-024 | When a child spawn repeats an earlier spawn (the same child runId with the same input, or, without a runId, the same parent, parent step and input hash), the control plane shall return the existing child and its activity and create nothing; the same runId with different input shall be a conflict. Each start of a workflow's child entry names a runId of its own, so an entry started again after a rewind gets a new child. (child-runs) | integration_test | packages/domains/factory-runs/src/child-runs.test.ts |
| INV-DUR-025 | When a child run reaches any terminal status (worker completion, approval, rejection, cancel, termination, timeout or dead-letter), the control plane shall settle its parent's child_workflow activity in the same transaction, exactly once: settleChildActivity changes only an activity that is not yet finished. (child-runs) | integration_test | packages/domains/factory-runs/src/child-runs.test.ts |
| INV-DUR-026 | When a parent run reaches a terminal status, the control plane shall apply each open child's parentClosePolicy in the same transaction: terminate ends it terminated, request_cancel applies INV-DUR-007, abandon leaves it running; a child spawned without a policy gets the configured default. (child-runs) | integration_test | packages/domains/factory-runs/src/child-runs.test.ts |
| INV-DUR-027 | If an activity write targets a run_activities row that is already completed, failed, cancelled or timed_out, then the control plane shall refuse it with conflict and leave the row unchanged. (activities) | integration_test | packages/domains/factory-runs/src/run-activities.test.ts |
| INV-DUR-028 | When a worker records an activity for a run, the control plane shall accept it only from the worker holding the run's unexpired lease for the named current attempt, and shall refuse any other worker, an expired lease or stale attempt with conflict. (activities) | integration_test | packages/application/src/control-plane/use-cases/run-activities.test.ts |
| INV-DUR-029 | When a reviewer's decision is sent as a signal and no review of the run waits for it, the control plane shall refuse it with conflict and store nothing, so that a decision is never kept for work the reviewer has not seen. (approvals) | integration_test | packages/application/src/control-plane/run-workflow/waits.test.ts |

## Failure Modes

| ID | Description | Mitigation |
|-----|-------------|------------|
| - | A late reviewer decision revives a cancelled or timed-out run. Prevented by INV-DUR-002 and INV-DUR-017. | - |
| - | The control plane crashes after commit and before emit, so the event log misses a transition. Prevented by INV-DUR-003. | - |
| - | Two writers race on one run (approval and cancel, completion and terminate): the loser's conditional update matches no row and reports conflict (INV-DUR-001). | - |
| - | A rewound or resumed step replays a stale saved result. Prevented by INV-DUR-018 and INV-DUR-020. | - |
| - | A factory edit while runs are in flight changes the workflow they carry out. Prevented by INV-DUR-006. | - |
| - | An operator cancels a running run but the worker is gone: the lease expires and task-dispatch INV-DISPATCH-004 ends it cancelled instead of requeueing it. | - |
| - | A client retries a signal after a timeout and the run receives it twice. Prevented by INV-DUR-013. | - |
| - | A child dead-letters and its parent waits on the child activity forever. Prevented by INV-DUR-025. | - |
| - | A runaway parent spawns unbounded children or a client floods a run with signals. Prevented by INV-DUR-015 and INV-DUR-022. | - |
| - | Migration risk: the new request_id column or index is missing on an existing database. ensureColumns plus POST_MIGRATION_INDEXES are idempotent; drizzle-parity.test.ts proves declaration and DDL agree. | - |

## Edge Cases

| ID | Description |
|-----|-------------|
| - | Two signals of one name sent in the same millisecond are consumed in send order (rowid tiebreak). |
| - | A cancel request arrives after the worker has already reported completion in the same second: the completion transaction wins if it commits first (run passed or failed, cancel refused as terminal); otherwise the run ends cancelled. |
| - | Terminate on a run already terminal is a conflict, not a second event. |
| - | Resume of a passed run with invalidateDownstream false forgets the named step alone and still records run_reset. |
| - | A factory deleted after a run was created: its journal and its pinned workflow still govern resume. |
| - | A runs.cancel of a waiting-human-review run supersedes its pending gates and times out their waiters in the same transaction. |
| - | Parent-close with request_cancel on a queued child cancels it at once; on a running child it records a cancel request. |
| - | Recursive propagation stops at MAX_WORKFLOW_DEPTH and never loops on a corrupted parent link (visited set). |
| - | A due clock whose run was cancelled is retired, so the sweep's due set shrinks to zero. |
| - | A spawn retried without runId after the first child finished returns the finished child, not a new one (decision: dedupe window). |

## Work Breakdown

- Slice DR1a, run state machine, events and reset (INV-DUR-001 to 006). Files: packages/domains/factory-runs/src/run-state-machine.ts (new) and .test.ts, run-status-writers.test.ts (new), run-version-pin.ts (new) and .test.ts, control-plane-runs.ts, index.ts (exports); packages/application/src/control-plane/workflow-engine.ts and workflow-engine.test.ts (new); use-cases/runs.ts (resumeRun handler only). Lands first: every other slice in both docs uses transitionRun. INV-DUR-004 starts with an allowlist of the current raw writers (execution-repo.ts, queues-andon.ts, workflow-engine.ts) that the dispatch slices shrink.
- Slice DR1b, cancellation, termination and run timeout (INV-DUR-007 to 010). Files: packages/domains/factory-runs/src/run-cancellation.ts (new) and .test.ts, run-timeouts.ts (new) and .test.ts; packages/application/src/control-plane/use-cases/run-control.ts (new) and use-cases/index.ts (registration); packages/config/src/factorify-config.ts and config-toml.ts ([runs] section). Depends on DR1a. The renew response and reclaim halves are task-dispatch INV-DISPATCH-004 and 005; the periodic call of timeOutExpiredRuns is wired by the task-dispatch maintenance slice.
- Slice DR2, signals, approvals and journal (INV-DUR-011 to 021). Files: packages/domains/factory-runs/src/durable-workflow.ts, human-approval.ts, schema.ts (workflowSignals.request_id and index); new tests durable-signals.test.ts, durable-approvals.test.ts, durable-journal.test.ts; packages/application/src/control-plane/db/migrations.ts (workflow_signals ensureColumns and index only); packages/application/src/control-plane/use-cases/workflow-signals.ts and workflow-signals.test.ts (new); schemas-execution.ts (SendWorkflowSignalInputSchema.requestId and AwaitWorkflowSignalInputSchema.attempt only). Depends on DR1a for transitionRun in approval decisions.
- Slice DR3, child runs and activities (INV-DUR-022 to 028). Files: packages/domains/factory-runs/src/run-hierarchy.ts, child-runs.test.ts (new), run-activities.test.ts (new); packages/application/src/control-plane/queues-andon.ts (spawnChildWorkflow body only, lines 202-373, replaced by a call to spawnChildRun); use-cases/runs.ts (recordRunActivity only) and use-cases/run-activities.test.ts (new); schemas-execution.ts (ChildWorkflowSpawnInputSchema.parentClosePolicy only). Depends on DR1a (terminal transitions call settleChildActivity and applyParentClosePolicy) and DR1b (requestRunCancel).

## Retention

- docs: All versions retained
- Run history retention (journal, signals, activities) is specified in task-dispatch-invariants (INV-DISPATCH-024, 025).

## Testing Strategy

## Traceability
Every test that proves an invariant carries a `// @spec INV-DUR-NNN` comment on the line above its
`it(...)`, so `tx spec discover` maps it. One invariant may have several tests; each test names one
invariant id per comment line.

## Database
Tests run on an in-memory SQLite database (node:sqlite) with the real control-plane schema, never a
mock:
- Domain tests (packages/domains/*/src) follow packages/domains/agents/src/agent-sessions.test.ts and
  packages/domains/factory-runs/src/durable-workflow.test.ts: Drizzle-declared tables
  (workflow_signals, workflow_journal, approval_gates, run_activities, factory_events) are created
  from their definitions, indexes and partial-index WHERE clauses included, which
  drizzle-parity.test.ts holds equal to the hand-written DDL. factory_runs has no control-plane
  Drizzle definition, so slice DR1a adds a `createControlPlaneRunsTable(raw)` helper to
  packages/domains/factory-runs/src/testing.ts holding the full factory_runs DDL (including the
  ensureColumns extras), and a case in packages/application/src/control-plane/db/drizzle-parity.test.ts
  proves the helper's columns equal the migrated table. Domain tests stop hand-writing column subsets.
- Application tests (packages/application/src/control-plane/**) use `openSqliteDb(":memory:")` and
  `runMigrations(db)`, the exact production DDL.
- Time is injected (`at`, `now`), never read from the wall clock inside an assertion.

## Requirement traceability
| Invariant | Test file | Key assertion |
|-----------|-----------|---------------|
| INV-DUR-001..003 | packages/domains/factory-runs/src/run-state-machine.test.ts | every illegal pair in the transition table returns conflict and the row and event log are unchanged; a thrown error inside the transaction leaves neither row change nor event |
| INV-DUR-004 | packages/domains/factory-runs/src/run-status-writers.test.ts | scanning packages/** and apps/** finds no status write outside the allowlist |
| INV-DUR-005 | packages/application/src/control-plane/workflow-engine.test.ts | unknown fromStage writes nothing; run_reset payload lists invalidated keys |
| INV-DUR-006 | packages/domains/factory-runs/src/run-version-pin.test.ts | naming another workflow after creation leaves the run on its own |
| INV-DUR-007..009 | packages/domains/factory-runs/src/run-cancellation.test.ts | queued run cancels at once; running run gets one __cancel request; propagation reaches grandchildren and activities |
| INV-DUR-010 | packages/domains/factory-runs/src/run-timeouts.test.ts | runs older than max open time end timed_out; younger and terminal runs untouched |
| INV-DUR-011..013, 015 | packages/domains/factory-runs/src/durable-signals.test.ts | equal-timestamp order, request-id dedupe, bounds |
| INV-DUR-014 | packages/application/src/control-plane/use-cases/workflow-signals.test.ts | non-holder await refused, signal still buffered |
| INV-DUR-016..018 | packages/domains/factory-runs/src/durable-approvals.test.ts | decision on a cancelled run is refused; rewind invalidates journal |
| INV-DUR-019..021 | packages/domains/factory-runs/src/durable-journal.test.ts | first result kept; invalidated rows kept; stale clocks retired |
| INV-DUR-022..026 | packages/domains/factory-runs/src/child-runs.test.ts | bounds, idempotent spawn, settlement on every terminal path, parent-close policies |
| INV-DUR-027 | packages/domains/factory-runs/src/run-activities.test.ts | finished activity refuses updates |
| INV-DUR-028 | packages/application/src/control-plane/use-cases/run-activities.test.ts | stale attempt refused |

## Mutation checks
Each slice proves its tests can fail: remove the guard (for example the `status IN (:from)` clause,
the `request_id` lookup, the finished-status check in settleChildActivity, or the same-transaction
event insert), run the named test file, and confirm it goes red before restoring the guard. Record
the mutation and the failing test name in the pull request.

## Failure injection
- Throw inside the transaction after the status update to prove the event and the status roll back together.
- Interleave two transitions on one run (approval and cancel) and assert exactly one wins.
- Replay the same signal requestId and the same child spawn three times.

## Commands
- Unit and integration: `pnpm --filter @tx-agent-kit/factory-runs test` and `pnpm --filter @tx-agent-kit/application test`.
- Traceability: `tx spec discover` then `tx spec gaps` must list no INV-DUR id once its slice lands.
