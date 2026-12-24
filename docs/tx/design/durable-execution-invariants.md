# Durable execution invariants

**Kind**: design
**Status**: changing
**Version**: 1

## Problem Definition

Factorify runs factories as durable runs, modelled on Temporal: a run row in factory_runs, steps
carried out by workers under leases, a workflow journal, durable signals, human approval gates, child
runs and durable clocks. People, workers and timers act on one run at the same moment, and any of them
may stop half way. What a run is, what it has done and what it waits for must still have one answer.

This document covers the run lifecycle, journal, signals, approvals, child runs, cancellation,
termination, timeouts and reset. Task dispatch (claim, leases, retries, workers, schedules, API
idempotency, retention) is in task-dispatch-invariants, which uses the run state machine defined here.

## Goals

- Every factory_runs status change goes through one declared state machine, commits with its event, and leaves terminal states only through a recorded reset.
- Runs can be cancelled, terminated and timed out, and the outcome reaches their child runs and activities.
- The journal, signals and approval gates are first-writer-wins, ordered, deduplicated and bounded.
- Each run is pinned to its factory definition, and each child is settled exactly once and closed with its parent.

## Architecture

Checks live in domain services under packages/domains/* and in packages/application.
apps/control-plane and packages/worker are thin adapters and own no invariant.

In packages/domains/factory-runs/src:
- run-state-machine.ts: the statuses, the transition table and `transitionRun`, which updates the status
  only from the statuses it expects and appends the run's event in the same transaction. The caller
  announces the event after the commit (INV-DUR-001 to 004).
    queued -> running | cancelled | terminated | timed_out
    running -> queued | passed | failed | waiting-human-review | sleeping | cancelled | terminated | timed_out
    sleeping | paused -> queued | cancelled | terminated | timed_out
    waiting-human-review -> rejected | queued (approved, rewind, or another wait answered) | cancelled | terminated | timed_out
    every status but running -> queued with kind = "reset", the only way out of passed, failed, rejected,
      cancelled, terminated and timed_out
    queued | running | sleeping | paused | waiting-human-review -> failed only with kind = "retire" (a run made
      of stages, which nothing can carry out)
  Nothing puts a run into paused today; the status is kept for old rows.
- control-plane-runs.ts: creates runs, holds them for a review, and settles and wakes them.
- run-version-pin.ts: keeps a new run's factory version, workflow and rubric in its manifest_json (INV-DUR-006).
- run-cancellation.ts and run-timeouts.ts: cancel, terminate and time out (INV-DUR-007 to 010). A cancel
  request on a running run is a workflow_signals row with the reserved name `__cancel`. User signals may not
  use the `__` prefix.
- durable-workflow.ts (signals and clocks), approval-gates.ts (reviews), run-entries.ts (the journal) and
  run-reset.ts (what going back forgets): INV-DUR-005, 011 to 021, 052 and 053.
- run-hierarchy.ts and run-scope.ts: child runs, activities, and what closes with a run (INV-DUR-022 to 026).

In packages/application/src:
- workflows/workflow-engine.ts resumes a run (INV-DUR-005).
- features/runs and features/workflow-signals: the operations people and workers call.
- platform/db/sqlite.ts opens the database file, and migrations.ts beside it brings its tables up to date
  (INV-DUR-034, 035).

The limits are in the [runs] section of config.toml.

## Also held, without an id
- A run id is unique, and a claim is the only thing that raises a run's attempt counter.
- A signal is stored before it is acknowledged, and kept until something waits for it.
- A run has one pending review for each gate id, and a decided review takes no second answer.

## Data Model

| Table.column | Values | Meaning |
|--------------|--------|---------|
| workflow_signals.request_id | the sender's own id, or NULL | Unique for each run, so a signal sent twice is kept once (INV-DUR-013) |
| workflow_signals.signal_name | `__cancel` | A cancel request on a running run: delivered while it is open, consumed once the run is cancelled (INV-DUR-007) |
| workflow_signals.status | refused | Sent before the workflow asked, and not what it then asked for (INV-DUR-052) |
| workflow_journal.wait_json | accepts | The JSON Schema of the value that a signal's wait takes (INV-DUR-052) |
| workflow_journal.status | invalidated | A forgotten result kept for history (INV-DUR-020) |
| workflow_journal.status | retrying | A step whose try failed for now and was announced (INV-WF-088). It is running to everybody else |
| factory_runs.manifest_json | factoryVersion, workflow { name, version }, rubric { passMark, criteriaJson } | Written when the run is created (INV-DUR-006) |
| factory_runs.history_pruned_at | ISO-8601 UTC, or NULL | When retention deleted the finished entries of the run, which cannot be resumed after it (INV-DUR-050) |
| factory_runs.parent_close_policy | terminate, request_cancel, abandon | What a child does when its parent ends (INV-DUR-026) |

Each transition writes one factory_events row with { fromStatus, toStatus, kind, attempt, reason? }.
A reset writes run_reset with { fromStatus, fromStage, toStage, mode, invalidatedJournalKeys, replacedWork, actor }.

## Invariants

| ID | Rule | Enforcement | Reference |
|-----|------|-------------|-----------|
| INV-DUR-001 | When any code path changes factory_runs.status, the control plane shall perform the change through transitionRun as an UPDATE conditional on the expected prior statuses in the declared transition table, and shall return a conflict and leave the row unchanged when the run is in any other status (illegal transitions and concurrent writers are rejected, never last-writer-wins). (run-lifecycle) | integration_test | packages/domains/factory-runs/src/run-state-machine.test.ts |
| INV-DUR-002 | While a run is in a terminal status (passed, failed, rejected, cancelled, terminated, timed_out), the control plane shall refuse every change of its status, step or lease other than a reset, and report a conflict. Its verdict, score, reward, late spend and file address may still be recorded. (run-lifecycle) | integration_test | packages/domains/factory-runs/src/run-state-machine.test.ts |
| INV-DUR-003 | When transitionRun commits a status change, the control plane shall have inserted exactly one factory_events row for that transition (fromStatus, toStatus, kind, attempt, actor) in the same transaction, so a rolled-back transition leaves no event and a committed one always has its event; a run's events read in append order match the order of its transitions. (run-lifecycle) | integration_test | packages/domains/factory-runs/src/run-state-machine.test.ts |
| INV-DUR-004 | No code outside run-state-machine.ts shall update factory_runs.status. A run is created as queued, by insertQueuedRootRun or spawnChildRun and nothing else. (run-lifecycle) | integration_test | packages/domains/factory-runs/src/run-status-writers.test.ts |
| INV-DUR-005 | When an operator resumes a run, the control plane shall refuse a named step that the run's journal never had, or a step's note, with bad_request and write nothing, and otherwise shall, in the same transaction as the reset to queued, record a run_reset event naming the previous status, previous step, target step, mode, actor and the journal keys it invalidated. The reset shall withdraw the run's pending reviews and clear the capabilities it asked for and its backoff. A resume may name any other entry the run ever had, also one that is not finished or was already forgotten; naming one again forgets nothing twice. A resume that names no step shall do again only what INV-WF-020 and INV-DUR-053 forget. (run-lifecycle) | integration_test | packages/application/src/workflows/workflow-engine.test.ts |
| INV-DUR-006 | However a run is created (queue push, schedule, webhook, child spawn, topic proposal or benchmark replay), the control plane shall store the factory's version, the name and version of its workflow, and its rubric with its version, pass mark and criteria in the run's manifest_json, over anything the caller supplies. Claims, retries, resumes and rewinds shall keep the run to that workflow, its rubric and its pass mark even after the factory names others, and whatever decides or shows whether the run passed shall go by them. A run whose manifest names no rubric goes by its factory's. What estimates or looks for better arms (benchmarks, the Pareto frontier and GEPA) goes by the factory's pass mark as it stands. The factory's approval mode and its own minimum score for approving a review count as they stand, also for runs under way. (run-lifecycle) | integration_test | packages/domains/factory-runs/src/run-version-pin.test.ts |
| INV-DUR-007 | When an operator cancels a run that is queued, sleeping, paused or waiting-human-review, the control plane shall transition it to cancelled at once; when the run is running, it shall record one durable cancel request (a delivered __cancel signal with actor and reason) and leave the lease in place, and a later completion of that attempt shall end the run cancelled, not passed or failed; signals sent by clients may not use the reserved __ prefix. (cancellation) | integration_test | packages/domains/factory-runs/src/run-cancellation.test.ts |
| INV-DUR-008 | When a run is cancelled or terminated, the control plane shall, in the same transaction, mark its scheduled and running run_activities cancelled, supersede its pending gates, use up its cancel request, and apply INV-DUR-026 to its open children. (cancellation) | integration_test | packages/domains/factory-runs/src/run-cancellation.test.ts |
| INV-DUR-009 | When an operator terminates a run that is not terminal, the control plane shall transition it to terminated immediately, clear its lease, and record the reason and actor in the run event in the same transaction; the audit log gets a copy afterwards, and where the two differ the event is what counts. A later completion from the former holder shall be refused with conflict while its spend is still recorded once. (cancellation) | integration_test | packages/domains/factory-runs/src/run-cancellation.test.ts |
| INV-DUR-010 | When the maintenance sweep runs, the control plane shall transition to timed_out, with reason execution_timeout, and clear the lease of, the open runs (queued, running, sleeping, paused or waiting-human-review) whose opt-in execution timeout (factory_runs.execution_timeout_sec, set by executionTimeoutSec on queue push or child spawn) has passed since their creation or latest reset, earliest deadline first and at most 100 in one sweep, leaving the rest to the next. In the same transaction it shall record the attempt under way as timed_out, cancel the run's other open activities, supersede its gates and apply INV-DUR-026 to its open children. As with Temporal's WorkflowExecutionTimeout, a run without one is never timed out, however long it waits; a worker that is gone is caught by its lease, a step that hangs by its own time limit (INV-WF-080), and a workflow that waits for nothing the engine knows of by INV-WF-083. (timeouts) | integration_test | packages/domains/factory-runs/src/run-timeouts.test.ts |
| INV-DUR-011 | If a signal is sent to a run in a terminal status, then the control plane shall refuse it with conflict and write no workflow_signals row; when a run reaches a terminal status, its waiting signals shall be marked timed_out. (signals) | integration_test | packages/domains/factory-runs/src/durable-signals.test.ts |
| INV-DUR-012 | When a run holds several delivered signals of one name that nobody has taken, they shall be taken in the order the control plane stored them (rowid), whatever its clock said. (signals) | integration_test | packages/domains/factory-runs/src/durable-signals.test.ts |
| INV-DUR-013 | When a signal names a requestId that the run already holds, the control plane shall return the original signal and write nothing, and the unique index on (run_id, request_id) shall make a second row impossible. (signals) | integration_test | packages/domains/factory-runs/src/durable-signals.test.ts |
| INV-DUR-051 | When a run ends, the control plane shall record with its end one signals_unused event that names the signals its workflow never used: those that nobody waited for and, when the workflow ended by itself, those that answered a wait it had given up. When the run used them all, it shall record none. The signals themselves shall stay as they are. (signals) | integration_test | packages/domains/factory-runs/src/durable-signals.test.ts |
| INV-DUR-015 | If a signal's payload exceeds the configured maximum size, or a signal sent to a run would add one to a run that already holds the configured maximum of open (waiting or delivered) signals, then the control plane shall refuse it with payload_too_large and store nothing. A signal that answers one the run waits for, and a request to cancel, shall be taken at the limit too. (signals) | integration_test | packages/domains/factory-runs/src/durable-signals.test.ts |
| INV-DUR-016 | When an approval gate is entered, the control plane shall accept it only for a run in running status and shall refuse a run in any other status with conflict, creating no gate and no waiter. (approvals) | integration_test | packages/domains/factory-runs/src/durable-approvals.test.ts |
| INV-DUR-017 | When a reviewer decides a pending gate whose run is no longer waiting-human-review, the control plane shall mark the gate superseded, refuse the decision with conflict, and leave the run and annotations unchanged; when a run that waits for several things moves on because one was answered, or because a signal was sent to wake it, its other pending gates shall be superseded in the same transaction, and a review the workflow still needs shall get a new gate. (approvals) | integration_test | packages/domains/factory-runs/src/durable-approvals.test.ts |
| INV-DUR-018 | When a reviewer sends a run back, what INV-WF-019 forgets shall be forgotten in the transaction of the decision, and a refused decision shall change nothing. (approvals) | integration_test | packages/domains/factory-runs/src/durable-approvals.test.ts |
| INV-DUR-020 | When entries are forgotten (by a resume, a rewind, or as the unfinished entries of a run that ends), the control plane shall mark their journal rows invalidated and keep them, re-keyed so the original idempotency key is free, and a replay shall ignore invalidated rows; no code path other than retention shall DELETE from workflow_journal. (journal) | integration_test | packages/domains/factory-runs/src/durable-journal.test.ts |
| INV-DUR-021 | When the clock sweep runs at an injected time now, it shall finish every live timer whose wake_at is at or before now, whatever its run is doing, and no other, and shall queue a run again only when the run was put down for that timer. A timer that began later than now, by a clock that was ahead, shall end no later than its whole time from now. (journal) | integration_test | packages/domains/factory-runs/src/durable-journal.test.ts |
| INV-DUR-022 | If spawning a child would exceed MAX_WORKFLOW_DEPTH or the configured maximum number of children per parent run, then the control plane shall refuse the spawn with bad_request and create no run and no activity. (child-runs) | integration_test | packages/domains/factory-runs/src/child-runs.test.ts |
| INV-DUR-023 | If a child that does not exist yet is spawned under a parent run that is in a terminal status, then the control plane shall refuse it with conflict and create nothing. (child-runs) | integration_test | packages/domains/factory-runs/src/child-runs.test.ts |
| INV-DUR-024 | When a child spawn repeats an earlier spawn (the same child runId with the same input, or, without a runId, the same parent, parent step and input hash), the control plane shall return the existing child and its activity and create nothing, also when the parent has ended since; the same runId with different input shall be a conflict. A workflow's child entry names a runId of its own each time it starts, so one that is done anew after a rewind gets a new child, unless INV-DUR-059 says that it goes on with the one it had. (child-runs) | integration_test | packages/domains/factory-runs/src/child-runs.test.ts |
| INV-DUR-059 | When a resumed run asks again, with the same wait, for a child run that did not pass, or that ended with it, the control plane shall let it go on with that same child in the same transaction: one that is open shall be waited for, one that failed or was stopped shall be resumed with its finished entries kept, and one that passed since shall give its value from its journal. The same shall hold for a child of that child. A new child shall start when the run was sent back to something that had finished before the child started, or to the wait itself while it was open, and when the child cannot go on: its history was deleted, or no registered worker has its workflow and a new child would have another version of it. (child-runs) | integration_test | packages/application/src/workflows/run-workflow/waits.test.ts |
| INV-DUR-025 | When a child run reaches any terminal status (worker completion, approval, rejection, cancel, termination, timeout or dead-letter), the control plane shall settle its parent's child_workflow activity in the same transaction, exactly once: settleChildActivity changes only an activity that is not yet finished. (child-runs) | integration_test | packages/domains/factory-runs/src/child-runs.test.ts |
| INV-DUR-026 | When a parent run reaches a terminal status, the control plane shall apply each open child's parentClosePolicy in the same transaction: terminate ends it terminated, request_cancel applies INV-DUR-007, abandon leaves it running. Whoever starts the child, a workflow or a caller of the API, may name the policy; a child spawned without one gets the configured default. A child that ends, or is asked to cancel, shall have the policies of its own children applied in the same transaction, down to MAX_WORKFLOW_DEPTH levels below the run that ended and to each run once; an abandoned child and everything below it are left alone. (child-runs) | integration_test | packages/domains/factory-runs/src/child-runs.test.ts |
| INV-DUR-029 | When a reviewer's decision is sent as a signal and no review of the run waits for it, the control plane shall refuse it with conflict; when a signal named human_approval or human_approval:<review> holds no decision that can be read, it shall refuse it with bad_request. Either way it shall store nothing, use up no waiter and wake no run, so that nobody thinks a decision was taken that was not. When a workflow asks for a signal of its own by the name human_approval, it shall refuse that with bad_request too. (approvals) | integration_test | packages/application/src/workflows/run-workflow/waits.test.ts |
| INV-DUR-030 | When a reviewer decides a review, the control plane shall keep the verdict, note, tags and the review page's own fields as one annotation in the transaction of the decision, and shall hand the same to the workflow as the review's value, or to the step the run is sent back to. (approvals) | integration_test | packages/domains/factory-runs/src/durable-approvals.test.ts |
| INV-DUR-031 | The control plane shall take a good or bad verdict outside a review only for a run that has ended, and refuse any other with conflict; a note shall be kept at any time and shall not change the run. (approvals) | integration_test | packages/domains/factory-runs/src/run-reviews.test.ts |
| INV-DUR-032 | Until a comparison of two runs is answered, nothing the control plane says of it shall tell which run is on which side: the sides shall be drawn by chance when it is opened and kept from then on, also when the two are opened again because one has gone on, each file shall be named after its side and served under the comparison's own address, and a refusal to serve one shall name neither run. (approvals) | integration_test | packages/domains/factory-runs/src/run-comparisons.test.ts |
| INV-DUR-033 | The answer to a comparison shall be kept once, in one transaction with an annotation of each of its two runs. A second answer shall be refused with conflict, and the same two runs shall not be suggested for comparison again; a person may still open them by hand. An answer is about the two as they were put side by side: once either has gone on, it shall be refused with conflict, as shall reading the comparison, and opening the two again shall make a new one; and after an answer the approval of a run that has gone on since shall not be offered. (approvals) | integration_test | packages/domains/factory-runs/src/run-comparisons.test.ts |
| INV-DUR-034 | What the control plane has answered as stored (a step, a review, a signal, a push) shall survive a power cut: each commit shall be written through to the disk before the answer. So shall each file on a disk that the journal names, whole and under its name, before the journal names it: what a step publishes, what a workflow returns, what a provider was paid to make, and what an import brings. (storage) | integration_test | packages/application/src/platform/db/sqlite.test.ts |
| INV-DUR-035 | If the database was written by a newer version, then the control plane shall not start, shall say which version of the tables it found and which it knows, and shall leave the file as it was. (storage) | integration_test | packages/application/src/platform/db/sqlite.test.ts |
| INV-DUR-040 | When the work of another control plane is brought into this one, every row of it shall be written in one transaction, after a backup of this database and after every file is in its place with the content that was recorded of it. A failure before the end shall leave the database as the backup has it, but for the record of the backup itself. (import) | integration_test | packages/application/src/workflows/import/import.test.ts |
| INV-DUR-041 | An import shall never change a run that is here, nor anything that hangs on it. A run with the id of another run here, a file with the name of another file here, or a run that a worker still holds shall be named, and nothing shall be taken. Something made in another system that a run of each has on record shall stay with the run that is here, and be named. (import) | integration_test | packages/application/src/workflows/import/import.test.ts |
| INV-DUR-042 | An import shall never write to the database file or the files of the control plane that it takes from. It shall read a copy of the database with its write-ahead log, and shall refuse one that is damaged, that no control plane made, or that a newer version made. (import) | integration_test | packages/application/src/workflows/import/import.test.ts |
| INV-DUR-043 | The same import a second time shall take nothing, write nothing and add nothing to what an arm has earned. (import) | integration_test | packages/application/src/workflows/import/import.test.ts |
| INV-DUR-044 | A run that was brought in shall go on from its last finished step: a decision, a due timer or the end of a lost lease moves it as it does any run, and the files that its journal names in the other control plane's folder or bucket shall be found in this one's. (import) | integration_test | packages/application/src/workflows/import/import.test.ts |
| INV-DUR-050 | When retention has deleted the finished entries of a run, the control plane shall refuse to resume it or send it back, saying that its history was deleted and that its input can be queued again as a new run, and the workbench and the run's diagnosis shall say so in place of offering to resume it. (run-lifecycle) | integration_test | packages/application/src/workflows/run-workflow/pruned-history.test.ts |
| INV-DUR-052 | When a workflow waits for a signal and says what value it accepts, the control plane shall refuse a value that does not fit with bad_request and the reason, and leave the run waiting; one that was sent before the wait began shall be set aside with an event, and the next one that fits shall be taken. Where the control plane cannot tell, it shall let the value through, because the workflow reads it with its own schema. (signals) | integration_test | packages/application/src/workflows/run-workflow/waits.test.ts |
| INV-DUR-053 | When a run failed because its workflow could not read the value of a signal, a resume shall forget that signal with the entries that failed, so that the workflow waits for it again, and the run's diagnosis shall name the signal to send. (signals) | integration_test | packages/application/src/workflows/run-workflow/waits.test.ts |
| INV-DUR-054 | Before an update restarts a control plane, it shall have a whole copy of its database and shall have said where that is. A control plane that answers makes that copy; otherwise the update makes it, beside the database. When the copy fails it shall restart nothing, unless --now was given and the control plane does not answer or stays as it is: then it shall say so once and go on. When the newer version changes the tables, it shall have such a copy before it changes the checkout as well, of each database of the checkout, also where the control plane is stopped or left alone, and shall name as the way back the newest copy from before the tables changed. Going back to an earlier version shall keep the database as it is. When the database of a control plane of the checkout, whether that runs or not, has newer tables than the earlier version knows, the update shall say, before it stops anything, that the copy has to be put back first, and shall change nothing. Only where it cannot read the database and goes by the version of the code, --now carries on. It shall name each service that it could not check for this. (storage) | integration_test | apps/cli/src/commands/update.test.ts |
| INV-DUR-056 | When a queue push holds an item whose payloadJson does not read as one JSON object, the control plane shall refuse the whole push with bad_request before it writes anything, naming the item, and it shall save no schedule with such a payload, whether the schedule is created or changed. It shall create no child run whose payloadJson does not read as JSON. A webhook delivery that is no JSON object counts as an empty one, because its filters and its mapping say what the run gets. (run-lifecycle) | integration_test | packages/application/src/workflows/queues-andon.test.ts |
| INV-DUR-060 | While the control plane runs with R2, it shall copy its database there every every_hours hours of [backups], counted from the newest copy and so however often it restarts, and shall try again an hour after one that failed. When the newest copy is not in R2, as after an import, one shall be due at once. Only a copy that SQLite finds sound and that arrived whole shall count, and only then shall older ones be deleted: all but the newest keep_latest of those that its own database names. Whatever else is in the bucket shall stay, such as the copies of another control plane, and those made after the copy that this database was put back from. At 0, and without R2, it shall make none by itself. (storage) | integration_test | packages/application/src/workflows/backup.test.ts |
| INV-DUR-061 | The control plane shall make one copy of its database at a time, in a folder beside the database that it empties first, so that nothing of a copy that was cut short stays for longer than until the next. A copy that stays on this disk shall have its name only once it is whole and written through. Of those the newest 24 shall stay, among them always the one just made, and no file that it did not name shall be deleted. (storage) | integration_test | packages/application/src/workflows/backup.test.ts |
| INV-DUR-070 | When an agent counts what its whole conversation has cost, the worker shall bill a turn that carries one on, or a copy of one, only for what it added to the count that the conversation's last answer left. When that count is not known, or the two do not fit together, the turn's cost shall be unknown, and never that of the turns before it. (spend) | integration_test | packages/worker/src/step-host.test.ts |
| INV-DUR-071 | The system shall keep what each answer of an agent used (its provider and model, how it was paid for, its price by the provider's own word, its tokens of each kind and its duration), and each program that was to buy something and did not say what it paid. It shall keep this whoever pays, however the step ended and however late it is told, once for each attempt and step, for good. None of it is money: no cost of a run or an arm and no cap shall count it. Where no price was named, the record shall say so, and not that it was nothing. An answer that carries a conversation on shall be said to have used its own tokens, and none of those before it. (spend) | integration_test | packages/application/src/workflows/run-workflow/step-usage.test.ts |
| INV-DUR-072 | While a cap on spend is on, the control plane shall say with each step that starts which providers a key has paid within what that cap counts (the run, the day, or the day of the run's queue) without a price in any of their answers. The worker shall refuse a paid call to them for good, as it does when its own attempt has paid them (INV-DISPATCH-073). (spend) | integration_test | packages/worker/src/step-usage.test.ts |
| INV-DUR-073 | The system shall keep what a step takes of its worker (the capabilities that it needs, and what those use up there) when the step starts, and how long it had run when it ends. It shall keep the time also of a step that was stopped before it ended, and when the run was no longer that worker's by then. It shall keep both once for each attempt and step, for good, so that a machine's time can be counted although its worker was killed. What an older worker does not tell shall be absent, and not said to be nothing. (spend) | integration_test | packages/application/src/workflows/run-workflow/step-needs.test.ts |
| INV-DUR-074 | Every time a run ends, however it does, the system shall keep in one record which end it is, when it was, the status, the rubric that the run was created with, with its version and pass mark, and what one good run of its factory makes and how many of those this one made. Of a run that passed it shall say who approved the work: a person at any of its reviews, or else, by what was so at its last review, the factory's rule or nobody yet, and that there was no review where there was none. A run that is reopened and ends again shall have one record more. The records shall hold no money, and shall never change or be pruned, so that a rubric or a factory that is loaded again does not change what earlier work was held to. (run-lifecycle) | integration_test | packages/application/src/workflows/run-workflow/closings.test.ts |
| INV-DUR-075 | The system shall tell what the work of a factory cost from the ledger alone, to the millicent, with each amount on one line: `making` or `rework` for a run that passed and was not called bad since, `scrap` for one that failed, was rejected, ran out of time or was called bad afterwards, `stopped` for one that somebody cancelled or terminated, and `open` for one that has not ended. Rework is each try of a step that failed, was cut off, was sent back or was done again since. What a step noted that it had bought counts by itself: it is rework once the step was sent back and bought it anew, and not when a try that failed left it to the next one. A good run is one unit of what its factory says that one makes, and the units shall be told apart by who approved them, or that nobody has looked at them yet. One unit costs what all runs that ended did, divided by the units, and is no number while there are none. What nobody knows shall be told as such, with how many tries it is of, and never as free. The answer shall be the same once the history of the runs is deleted. (spend) | integration_test | packages/application/src/features/economics/use-cases.test.ts |
| INV-DUR-076 | What a run cost shall include every run below it, however deep, while each run by itself counts once, for its own factory. What became of a run decides for all below it: what was made for one that came to nothing is lost with it. Below a good run, one that came to nothing is rework, and so is a good one whose work was thrown away when the run above it was sent back past it. That one shall count as replaced for its own factory, and make no unit. Runs that one of the same factory started shall make one unit together with it. (spend) | integration_test | packages/application/src/features/economics/use-cases.test.ts |
| INV-DUR-077 | The cost of some days shall be that of the runs that started in them, whatever those cost or came to since, where a day begins and ends at midnight in the time zone that is asked for. It shall be told arm by arm, by whichever of its two names a run has for its arm. What was paid on those days, whichever run it was for, shall stand beside it as a number of its own. (spend) | integration_test | packages/application/src/features/economics/use-cases.test.ts |

## Failure Modes

| ID | Description | Mitigation |
|-----|-------------|------------|
| - | A run that began in May ends in June, and its cost is in neither month, or in both. Prevented by INV-DUR-077. | - |
| - | An article pays for ten pictures in runs of their own. It is said to have cost what its own steps did, or the total of all factories has each picture twice. Prevented by INV-DUR-076. | - |
| - | A reviewer has an article written three times, half of the runs beside it fail, and nobody names a price for the checks. The report has what the last writing cost, and calls that the price of an article. Prevented by INV-DUR-075. | - |
| - | A rubric's pass mark is raised in June, and nobody can say any more what the work of May was held to, or whether a person ever looked at it. Prevented by INV-DUR-074. | - |
| - | The worker with the only GPU is killed three times in the middle of a film. The fourth try succeeds, and nothing says that the machine was held for the three before it. Prevented by INV-DUR-073. | - |
| - | A key pays a provider that names no price. Every new attempt, every other worker and every other run of the day has not heard of that and pays it once more, while the books say 0 and no cap is ever reached. Prevented by INV-DUR-072. | - |
| - | A subscription answers for a year, and nobody can say what the same work would cost by use, for each price was thrown away as it came. Prevented by INV-DUR-071. | - |
| - | Each step of a run carries the same conversation on, and its key is billed in the books for all the steps before it as well: ten equal steps come to 55 times the price of one, and the run stops at a cap it never reached. Prevented by INV-DUR-070. | - |
| - | A run that failed at its last step is resumed months later, when its history is gone, and pays for every step again. Prevented by INV-DUR-050. | - |
| - | A push has a stray comma in its input, and the run does paid work on an empty one. Prevented by INV-DUR-056. | - |
| - | A late reviewer decision revives a cancelled or timed-out run. Prevented by INV-DUR-002 and INV-DUR-017. | - |
| - | The control plane crashes after commit and before emit, so the event log misses a transition. Prevented by INV-DUR-003. | - |
| - | Two writers race on one run (approval and cancel, completion and terminate): the loser's conditional update matches no row and reports conflict (INV-DUR-001). | - |
| - | A rewound or resumed step replays a stale saved result. Prevented by INV-DUR-018 and INV-DUR-020. | - |
| - | A factory edit while runs are in flight changes the workflow they carry out. Prevented by INV-DUR-006. | - |
| - | A pass mark is raised while a run waits whose work was judged good and published: it would end as failed, or take another path on its replay and pay for other steps. Prevented by INV-DUR-006. | - |
| - | An operator cancels a running run but the worker is gone: the lease expires and task-dispatch INV-DISPATCH-004 ends it cancelled instead of requeueing it. | - |
| - | A client retries a signal after a timeout and the run receives it twice. Prevented by INV-DUR-013. | - |
| - | A person sends a signal with a typing mistake: the run would fail, and fail again with the same value when it is resumed. Prevented by INV-DUR-052 and INV-DUR-053. | - |
| - | A child makes a film and fails at the upload, its parent fails with it, and resuming the parent starts another child, which pays for the film again. Prevented by INV-DUR-059. | - |
| - | A child dead-letters and its parent waits on the child activity forever. Prevented by INV-DUR-025. | - |
| - | A runaway parent spawns unbounded children or a client floods a run with signals. Prevented by INV-DUR-015 and INV-DUR-022. | - |
| - | The power goes after a paid step was answered as stored, and the step is paid for again. Prevented by INV-DUR-034. | - |
| - | The power goes after a step was answered as finished, and the film it names is empty or gone. The step is never done again, so a reviewer sees a broken film. Prevented by INV-DUR-034. | - |
| - | An operator puts an older version back after an update, and it writes to tables it does not know. Prevented by INV-DUR-035. | - |
| - | Backups fail for a month and nobody sees it, while a rule that goes by age deletes the good ones. Prevented by INV-DUR-060: only a new copy takes the place of an old one, and the system check says that none was made. | - |
| - | A machine is replaced, and the copy of its empty database takes the place of the last good one. Prevented by INV-DUR-060: a control plane deletes only copies that its own database names. | - |
| - | An operator goes back to an older version, which then refuses the database, and nothing runs until somebody finds out why. Prevented by INV-DUR-054. | - |

## Edge Cases

| ID | Description |
|-----|-------------|
| - | Two signals of one name sent in the same millisecond, or after the clock went back, are taken in the order they were stored in. |
| - | A cancel request arrives after the worker has already reported completion in the same second: the completion transaction wins if it commits first (run passed or failed, cancel refused as terminal); otherwise the run ends cancelled. |
| - | Terminate on a run already terminal is a conflict, not a second event. |
| - | Resume of a passed run with invalidateDownstream false forgets the named step alone and still records run_reset. |
| - | A factory deleted after a run was created: its journal and its pinned workflow still govern resume. |
| - | A runs.cancel of a waiting-human-review run supersedes its pending gates and times out their waiters in the same transaction. |
| - | Parent-close with request_cancel on a queued child cancels it at once; on a running child it records a cancel request. |
| - | Recursive propagation stops at MAX_WORKFLOW_DEPTH and never loops on a corrupted parent link (visited set). |
| - | A timer whose run was cancelled is forgotten with the run's other unfinished entries, so the sweep never finds it. |
| - | A spawn retried without runId after the first child finished returns the finished child, not a new one. |

## Retention

- docs: All versions retained
- Run history retention (journal, signals, activities) is specified in task-dispatch-invariants (INV-DISPATCH-024, 025).

## Testing Strategy

## Traceability
Every test that proves an invariant carries a `// @spec INV-DUR-NNN` comment on the line above its
`it(...)`.

Tests run on an in-memory SQLite database, never a mock. Domain tests create the tables from their Drizzle
definitions, in packages/domains/factory-runs/src/testing.ts, which
packages/application/src/platform/db/drizzle-parity.test.ts holds equal to the migrated database.
Application tests run the real migrations. Time is passed in, never read from the clock.
