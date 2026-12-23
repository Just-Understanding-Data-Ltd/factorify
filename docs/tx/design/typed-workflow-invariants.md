# Typed workflow invariants

**Kind**: design
**Status**: changing
**Version**: 1

## Problem Definition

A factory's work is a workflow: a program that asks agents, runs commands, has the result judged,
waits for people and starts other runs. Workers on machines that come and go carry it out. A run has
to survive a crash, a retry or a move to another machine without paying for a finished step again,
put itself down while it waits, carry on when the answer comes, and go back to an earlier step with a
person's note. The program itself is not saved, so each of these rests on the run's journal.

## Goals

- The journal alone says what a run has done. Any worker that has the workflow can carry on from it.
- A finished step is never done again, unless a person sends the run back past it.
- A run that waits holds no worker, and no answer is ever missed.
- A worker takes on as much of each kind of work as its host has room for, and no more.

## Architecture

Related design docs: durable-execution-invariants (the run state machine, signals, reviews, child runs)
and task-dispatch-invariants (claims, leases, retry backoff).

- packages/sdk/src/protocol.ts: what a worker and the control plane say to each other.
- packages/sdk/src/journal.ts: what the engine needs from whoever runs it.
- packages/sdk/src/memory-run.ts: a journal in memory, for tests of workflows.
- packages/sdk/src/journal-rules/testing.ts: what every journal must do, as cases that are run against the one in
  memory and against the control plane's.
- packages/sdk (`/engine`): calls the workflow from the top, answers finished entries from the
  journal, runs the others and decides when to let go of the run.
- packages/application/src/control-plane/run-workflow: the only writer of the journal. Each call
  from a worker is one transaction.
- packages/domains/hosts/src/worker-queues.ts: worker queues, and what each uses up.
- packages/domains/hosts/src/resource-plan.ts: when a task may start, decided for each resource.
- packages/worker/src/queue-keeper.ts: what a worker's queues hold, and who waits for them in which order.
- packages/worker/src/machine-share.ts: what the workers of one machine tell each other of its GPU and
  memory, through files.
- packages/worker/src/gpu-turn.ts and apps/cli/src/with-gpu.ts: a turn on the GPU for work outside a run.
- packages/worker/src: claims runs, speaks to the control plane, and does the steps.

## One attempt
1. A worker claims a run and opens it, which returns every finished entry.
2. The engine calls the workflow. A finished entry answers at once. A new step is started, done and
   finished. A review, timer, signal or child run is asked for.
3. When no branch can go on, the worker leaves the run: to retry a step, to hand it to a worker with
   other capabilities, or to wait. When the workflow ends, the worker finishes the run.

## Terms
An entry is one named thing a workflow does: a step, an eval, a review, a timer, a signal or a child
run. It is finished once its outcome, a value or an error, is in the journal. An attempt is one claim of
the run by one worker.

A run queue is where runs wait on the control plane. A worker queue is how much of one kind of work a
worker does at once, and names the resource its tasks use up: the GPU, the machine's processor and
memory (`general`), or a provider's rate limit. The queues of one worker that use the GPU share it, as
those that use the processor do. The workers of one machine share its GPU and its memory. A provider's
rate limit is one queue's own. A task is a step that holds, or waits for, a slot in each of its worker
queues.

## Data Model

- factories.workflow_name and workflow_version: the workflow new runs of the factory carry out.
- factory_runs.manifest_json keeps `workflow: { name, version }`, as it was when the run was created.
- factory_runs.required_capabilities: what the next step needs, while the run is between workers.
- workflow_journal holds one live row per entry, keyed `step:<runId>:<name>`. started_seq and
  finished_seq come from one counter per run, so the order of what ran side by side is known.
- The worker's row lists the workflows it can carry out, as `name@version`.

## Invariants

| ID | Rule | Enforcement | Reference |
|-----|------|-------------|-----------|
| INV-WF-001 | The control plane shall save at most one outcome for each live entry of a run: when an entry that has finished is finished again, it shall keep the first outcome, change nothing, and answer with the first. (journal) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-002 | When a workflow reaches an entry the journal holds as finished, the engine shall answer with the saved outcome, a failure included, and shall not run its handler or ask for it again. (journal) | integration_test | packages/sdk/src/engine.test.ts |
| INV-WF-003 | When an attempt ends without reporting (a crash or a lost lease), the next attempt shall repeat only the steps that had started and not finished, and shall give each the idempotency key it had before, `<runId>/<step>`. (journal) | integration_test | packages/sdk/src/engine.test.ts |
| INV-WF-004 | If the code of a workflow, its compensations aside, makes a mistake (it uses one name for two entries in the same attempt, a name that cannot be used, or a step inside a step), then the engine shall end the run as failed with a message that gives the name, also when the workflow's code catches that failure or it was the loser of a race. It shall not run what was asked for, shall start nothing after it but compensations, and shall run those. (journal) | integration_test | packages/sdk/src/mistakes.test.ts |
| INV-WF-005 | When a step finishes, the control plane shall save its outcome, cost, score, blockers and file in one transaction, and shall refuse a value of more than 262,144 characters of JSON. (journal) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-006 | The control plane shall accept open, start, finish, ask, leave and finish-run only from the worker holding the run's unexpired lease for the attempt it names, and shall answer any other caller with conflict, changing nothing but the cost ledger; on a conflict the engine shall start nothing more in that attempt. (leases) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-007 | The control plane shall record what a step cost exactly once for each run, attempt and step, however often it is reported, and also when the step failed, will be retried, was stopped before it ended, or was reported after the lease was lost. (leases) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-008 | When a step fails with a retryable failure and the run has attempts left, the control plane shall save no outcome for it and queue the run again after the retry backoff; the next attempt shall do that step again and keep every finished entry. (retries) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-009 | When a step fails and its failure is not retryable, or no attempts are left, the control plane shall save the failure as the step's outcome, and the engine shall give the workflow a StepFailed with the step's name, signature and message, which the workflow may catch. (retries) | integration_test | packages/sdk/src/engine.test.ts |
| INV-WF-010 | The retry limit shall count only failed and timed-out attempts since the run last finished a step or an eval, or was last resumed by an operator, whichever came later. A step's note shall not count as a finished step, and neither shall a review, a timer, a signal or a child run. An attempt that ended in any other way, such as by waiting or by moving to another worker, shall not count. (retries) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-011 | The engine shall leave a run only when every branch waits, needs another worker or must retry, and every step it started has ended, with the result of each that finished and the cost of each that was stopped already reported; it shall leave at most once in an attempt and make no other call for the run after it. A step that was stopped at no cost, or that must start again on another worker, has no result to report. (leaving) | integration_test | packages/sdk/src/engine.test.ts |
| INV-WF-012 | When branches stop for different reasons, the engine shall leave for the first of these that applies: a retry, a worker with other capabilities, a wait. (leaving) | integration_test | packages/sdk/src/engine.test.ts |
| INV-WF-013 | When a worker leaves a run to wait, the control plane shall check the waits it names in the transaction that takes the run off the worker, and shall queue the run at once if any is ready; an answer that comes later shall queue the run once. No order of answer and leave may leave the run waiting for something it already has. (leaving) | integration_test | packages/application/src/control-plane/run-workflow/waits.test.ts |
| INV-WF-014 | When a wait is asked for the first time, the control plane shall start it: set the timer, open the review, listen for the signal or create the child run. Asking again, in any attempt, shall start nothing and shall not move a timer's end. (waits) | integration_test | packages/application/src/control-plane/run-workflow/waits.test.ts |
| INV-WF-015 | A review shall finish only by an approval, of a person or of the factory's rule, and its value shall say which; when a person rejects the work, the control plane shall end the run as rejected and never call the workflow again. (waits) | integration_test | packages/application/src/control-plane/run-workflow/waits.test.ts |
| INV-WF-016 | A timer shall be ready once its duration has passed since it was first asked for, never earlier, whatever restarts in between. (waits) | integration_test | packages/application/src/control-plane/run-workflow/waits.test.ts |
| INV-WF-017 | When a workflow waits for a signal, the control plane shall give it the oldest signal of that name the run has not used, one sent before the workflow asked included, and shall give each signal to one entry only. (waits) | integration_test | packages/application/src/control-plane/run-workflow/waits.test.ts |
| INV-WF-018 | A child entry shall have exactly one child run, which carries on without its parent's worker. When the child ends, the entry shall finish with the child's value if it passed and with a failure if it did not, whichever way it ended. (waits) | integration_test | packages/application/src/control-plane/run-workflow/waits.test.ts |
| INV-WF-019 | When a person sends a run back to a finished entry X, the control plane shall forget X and every entry whose started_seq is greater than X's finished_seq, and keep every other finished entry; if X is not a finished entry of the run, it shall refuse with bad_request and change nothing. (rewind) | integration_test | packages/application/src/control-plane/run-workflow/waits.test.ts |
| INV-WF-020 | When a failed run is run again, the control plane shall also forget its failed entries. Forgotten rows shall be kept for history under another key, and shall not be answers to a replay. (rewind) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-021 | When a run is sent back to a step, the control plane shall give that step alone the note and the value it had before, on every attempt until it finishes. (rewind) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-022 | When a reviewer sends a run back without naming a step, the control plane shall use the review's `rewindTo`, and otherwise the step that finished last before the review began. (rewind) | integration_test | packages/application/src/control-plane/run-workflow/waits.test.ts |
| INV-WF-023 | When a run is created, the control plane shall pin its factory's workflow name and version in the run's manifest, and a later change to the factory shall not change which workflow the run carries out, a retry, a rewind or a rerun included. (versions) | integration_test | packages/application/src/control-plane/run-workflow/creation.test.ts |
| INV-WF-024 | When a worker claims, the control plane shall never lease it a run whose pinned workflow is not in the worker's list, and shall go on to the next run it can take. (versions) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-025 | If two different workflows a worker is given have the same name and version, then the registry shall refuse them, naming the name and version they share, before the worker claims anything. (versions) | integration_test | packages/sdk/src/engine.test.ts |
| INV-WF-026 | When a run leaves because its next step needs other capabilities, the control plane shall record them on the run and queue it without a backoff, shall lease it only to a worker that registered all of them and has room in each, and shall clear them when it is claimed. (capabilities) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-027 | When the workflow returns a value, the control plane shall end the run as passed, unless the last eval that finished turned the work down (a score below the pass mark, or a blocker) and no review was approved after it: then it shall end the run as failed, naming that eval, its score and the pass mark. (ending) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-028 | When the workflow fails, the control plane shall end the run as failed with the error's signature and message and shall not retry it. (ending) | integration_test | packages/application/src/control-plane/run-workflow/run-workflow.test.ts |
| INV-WF-029 | When a run's cancellation was requested, the engine shall start no other step and shall stop the ones under way, and the control plane shall end the run as cancelled whatever the attempt reports. (ending) | integration_test | packages/worker/src/create-worker.test.ts |
| INV-WF-030 | A worker shall never run more steps of one capability at once than its worker queue has slots. A step shall hold room in its queues only while its handler runs, and its run for a second after that at most (INV-WF-070), so a run that waits holds none. (worker-queues) | integration_test | packages/worker/src/queue-keeper.test.ts |
| INV-WF-031 | A step that needs several capabilities shall take room in all of its worker queues at once or in none, so two runs can never each hold what the other needs. (worker-queues) | integration_test | packages/worker/src/queue-keeper.test.ts |
| INV-WF-032 | A resource's limit on tasks at once shall stay between one and the slots of its worker's queues; on the GPU it counts the tasks of all the machine's workers, and those of the others come on top of these slots. When the resource is full (the host's memory for every resource, then the GPU's memory, the processor or the provider's rate limit), the limit shall halve for all its queues together, never below one, and then not rise for a minute. After that, the limit of the processor and of a provider shall rise by one for each reading that shows room while every place is taken. The GPU's shall follow what runs there: one more than that when a reading shows room, and no more than that when it does not (INV-WF-060). Within the minute it shall only fall. (worker-queues) | integration_test | packages/domains/hosts/src/resource-plan.test.ts |
| INV-WF-033 | A published file shall be stored under its run, attempt and step, so neither an attempt that has lost its lease nor another step can overwrite it, and the hash and size recorded shall be those of the bytes that were stored. (files) | integration_test | packages/worker/src/step-host.test.ts |
| INV-WF-034 | A step shall publish only a regular file that is really inside the run's folder: a path or a link that leads outside it, a folder or a missing file shall fail the step. A step whose file could not be stored shall not finish; that failure is retryable. (files) | integration_test | packages/worker/src/step-host.test.ts |
| INV-WF-035 | A question that carries on a thread shall reach an agent that knows what was said up to the thread's answer and nothing said later, in the agent's own conversation when that ends there and is on this machine, and otherwise by being told of it. The thread that was carried on shall not change. (agents) | integration_test | packages/worker/src/step-host.test.ts |
| INV-WF-036 | A worker shall register `agent:<instanceId>` for an instance only while it has a worker queue for agents, or one of that very name, and the instance is on, set up and has its program on that machine. Every such step shall count against the queue for agents, unless the instance has its own. What an operator lists in the worker's `capabilities` shall be registered as it is. (agents) | integration_test | packages/worker/src/agent-instances.test.ts |
| INV-WF-037 | A score shall be optional: a run whose workflow finishes without a verdict passes, and a review of an `auto_approve` factory approves it, unless the factory sets `autoApproveMinScore`. When the metric `score` is recorded later, the control plane shall make it the run's score and correct the arm's reward for a passed run, without changing the run's status. (checks) | integration_test | packages/application/src/control-plane/use-cases/run-telemetry.test.ts |
| INV-WF-038 | A replay shall hand out finished entries one at a time in the order they finished, and an attempt shall be told of a wait that ended before any step that finished after it, so a race has the same winner every time. (engine) | integration_test | packages/sdk/src/order.test.ts |
| INV-WF-039 | When a worker cannot renew a run's lease, it shall stop the run once the time it was last granted has passed, with every program the run started. (leases) | integration_test | packages/worker/src/worker-loop.test.ts |
| INV-WF-040 | A worker shall keep on its disk what its steps have spent and not yet reported, and shall report it when it starts again after it was killed. The control plane shall count it once. (spend) | integration_test | packages/worker/src/owed-spend.test.ts |
| INV-WF-041 | A run shall count as at most one trial of its arm, by how it last ended: when a person resumes a run that passed or failed, the control plane shall take back the trial, the success and the reward it had counted, and count it again when it ends again. It shall never take back more than decay has left. (checks) | integration_test | packages/application/src/control-plane/run-workflow/arm-reward.test.ts |
| INV-WF-042 | When entries of a run are forgotten, the run's score and blockers shall become those of the last verdict that still stands, or none, so that a later end is not judged or rewarded by a score of work that was thrown away. A run that ends keeps the score it has, also one a person gave it after its last verdict. (checks) | integration_test | packages/application/src/control-plane/run-workflow/arm-reward.test.ts |
| INV-WF-043 | Every picture, video or sound that a step published shall be served while the run's history is kept: also one the step did not return, a file published before the last, and one of an earlier attempt. (files) | integration_test | packages/application/src/control-plane/artifacts.test.ts |
| INV-WF-044 | When a judge goes by criterion, the engine, not the judge, shall calculate the score, as the mean of the criteria's scores by weight, rounded exactly to one decimal, and count the failed hard blockers. A space around an id shall make no difference. An answer that leaves a criterion out, makes one up or gives one twice shall be tried again and never counted as 0, and a rubric whose criteria cannot be read shall fail the step for good before anything is asked. A judge that gives one score shall be as it is without this. (checks) | integration_test | packages/sdk/src/rubric.test.ts |
| INV-WF-045 | An arm's reward shall equal the sum of what its runs have earned, but for decay. When a run passes, and when the metric `score` or one its factory's reward formula names is recorded for a passed run, the control plane shall calculate the run's reward from everything known and change the arm by the difference in the same transaction, whatever the order the metrics come in, how often one comes, and whether the formula changed since. What was measured before the run last went back to do finished work again shall not count. A number that is not finite shall never reach the arm, and a factory without a formula shall earn by its score alone. (checks) | integration_test | packages/application/src/control-plane/run-workflow/reward-formula.test.ts |
| INV-WF-050 | The control plane shall delete a local file only after R2 has returned the same bytes as the file and every record of it, in one transaction, names the copy in R2; a file that no record of its run names shall be recorded then. A file that differs from its recorded hash, that changes meanwhile, or whose name in R2 is taken by other bytes shall stay as it is, and a move that stopped at any point shall be finished by a later pass. (files) | integration_test | packages/application/src/control-plane/local-files.test.ts |
| INV-WF-051 | The control plane shall move only regular files that it finds, without following a link, in the attempt and attachment folders of a run that is closed and has no open run in its tree, and never a file that another run or record names but for its case or the way its letters are composed. It shall check this before it reads the file and again in the transaction that updates the records. (files) | integration_test | packages/application/src/control-plane/local-files.test.ts |
| INV-WF-052 | A published file that moved to R2 shall be served at the address it had, and a step that is given its journalled `file://` address as a reference shall still read it, also when the run was sent back after it closed. When the run ends with that file again, it shall not be recorded a second time. A control plane without the settings that reach the file shall say where it is, as an error of the server. (files) | integration_test | packages/worker/src/moved-files.e2e.test.ts |
| INV-WF-053 | While move_local_files_to_r2 is off, or R2 is not set up, the control plane shall leave every local file and its records as they are. (files) | integration_test | packages/application/src/control-plane/local-files.test.ts |
| INV-WF-054 | An agent that a step gives tools shall be able to call them while it answers, with input that was checked against the tool's schema first. When the input does not fit, or the tool fails or crashes, the agent shall be told why and the step shall go on. A replay of a finished step shall call none of them again. (engine) | integration_test | packages/sdk/src/tool.test.ts |
| INV-WF-055 | The tools of an agent shall come from the workflow's code alone, whatever the arm: an arm shall not set them, and of each tool only its name shall be kept, in the factory's listing and with the step that gave it. A step that carries a conversation on shall give the agent only its own tools. Two tools with one name shall fail the step before anything is asked. (agents) | integration_test | packages/sdk/src/tool.test.ts |
| INV-WF-056 | When an agent cannot be given tools, a step that gives it some shall fail before the agent is started, naming the agent and the tools. An agent's program that answered without having looked at its tools shall fail the step too. (agents) | integration_test | packages/worker/src/step-host.test.ts |
| INV-WF-057 | The tools of a turn shall be served to its agent's program on this machine's own address only, for as long as the turn lasts, and to nobody without that turn's token, which shall never be in an argument or a file. The agent shall be allowed these tools and nothing else that it is not allowed without them. When the turn ends, the server and every call under way shall end with it. (agents) | integration_test | packages/providers/testing/src/contract.ts |
| INV-WF-060 | Whether a task may start shall be decided for its resource as a whole. After a reading that shows room on the GPU, at most one task more shall run there than ran when it was taken, whichever queue it is of, so that the next reading shows what that one did (INV-WF-065). Of those that wait and may start, the one that has waited longest shall go first, unless a run goes on with the room it has (INV-WF-070), and one behind it may go when that one does not fit. (worker-queues) | integration_test | packages/domains/hosts/src/resource-plan.test.ts |
| INV-WF-061 | A task shall start beside others of its resource only while the memory they say they take, with its own, is within what there is: 95% of the GPU's own memory, or the host's less the share it keeps free, which the GPU's tasks count against too when it has no memory of its own. When one on the GPU has not said, the last reading of its memory shall decide. (worker-queues) | integration_test | packages/domains/hosts/src/resource-plan.test.ts |
| INV-WF-062 | When a task has waited five minutes, no other shall take the room it needs until it has started, unless a run goes on with the room it has (INV-WF-070). This holds also when its run waits on the control plane as the first in line, and when it needs several queues that each have room but not for all of them together. A run that the control plane hands over before that one shall go before it here too. Of several queues it needs, the room shall be kept in one after the other, the GPU last. A task that is larger than the memory there is shall run alone. (worker-queues) | integration_test | packages/domains/hosts/src/resource-plan.test.ts |
| INV-WF-063 | A worker queue shall never stop: while its resource runs nothing else, one task of it may start whatever was read, also when nothing could be read, unless the place is kept for one that has waited too long, or for one of another worker of the machine that comes first and can start. (worker-queues) | integration_test | packages/domains/hosts/src/resource-plan.test.ts |
| INV-WF-064 | A worker shall name to the control plane, as `available`, only the capabilities whose next task may start at once, so a queue with a free slot on a resource without room is left out. When it has refused a step several of them together, it shall name these too, as one of the sets in `noRoomFor`, until it has room for all of the set at once, and the control plane shall hand it no run whose next step needs all of such a set. Until the control plane has answered, no step shall take room that was free: a run may go on with the room it has (INV-WF-070), which was not offered. (worker-queues) | integration_test | packages/worker/src/queue-keeper.test.ts |
| INV-WF-065 | The GPU shall be counted for the machine and not for each worker, whatever control planes its workers work for: a task shall start there only while none of theirs runs on it, in the place of one that has ended since the last reading, or while a reading leaves room for one more that was taken at least ten seconds after the last of the tasks there started, the worker's own included. A run that goes on with the room it has (INV-WF-070) does not add a task. A GPU queue shall have its slots once for all workers that have one of that name, whatever a reading shows. Where their numbers differ, each worker shall go by the largest of its own number and those of the workers whose tasks run in it, and shall run no more of its own tasks than its own number. (worker-queues) | integration_test | packages/worker/src/machine-share.e2e.test.ts |
| INV-WF-066 | The memory that tasks say they take shall be counted over all workers of the machine, for the GPU and for `general` queues. How many `general` tasks run at once shall stay each worker's own, and so shall its provider queues. (worker-queues) | integration_test | packages/domains/hosts/src/resource-plan.test.ts |
| INV-WF-067 | The workers of one machine shall have one line for what they share. Unless a run goes on with the room it has (INV-WF-070), none shall start a task there while one of another worker has waited longer and could start, and the room that is kept for a task that has waited five minutes shall be kept by them all. A task that waits for something its own worker's tasks have, such as a slot, shall hold up no other worker. (worker-queues) | integration_test | packages/domains/hosts/src/resource-plan.test.ts |
| INV-WF-068 | A worker that was killed or hangs shall hold up the machine's other workers for a minute at most: what it runs, waits for or decides shall count only while its process lives and renews it. When the place they share cannot be read or written, a worker shall say so once and go on with its own tasks alone. (worker-queues) | integration_test | packages/worker/src/machine-share.test.ts |
| INV-WF-069 | A command that `factorify with-gpu` runs shall wait for the GPU in the same line as the steps, take a slot of the queue it names or else of `gpu:heavy`, and count for every worker of the machine until it has ended, unless `with-gpu` itself is killed. It shall get the signals and give its exit code. When it ends or is stopped, what is left of its process group shall be stopped, and killed after ten seconds. The agents and commands of a step that has the GPU shall be told so, and there such a command shall start at once. (worker-queues) | integration_test | apps/cli/src/with-gpu.test.ts |
| INV-WF-070 | When a step ends and its run goes straight on to one that needs the same worker queues, that one shall have the room, however long others have waited, so that a run is finished before others are begun. Once a run has gone on like this for an hour, its next step shall wait in line like any other. The room shall be free at once when the run starts a step that needs something else, when another of its steps waits for the same already, when its resource has to do less, and when the attempt ends. It shall be free after a second when the run starts nothing. (worker-queues) | integration_test | packages/worker/src/queue-keeper.test.ts |
| INV-WF-071 | The run in memory that tests of workflows use shall answer every journal call as the control plane does in the same state: both shall pass one shared suite of journal rules, which says what the steps, costs, retries, waits, reviews, signals, rewinds, cancellations and ends of a run come to, and that a worker may die at any call. (journal) | integration_test | packages/application/src/control-plane/run-workflow/conformance.test.ts |
| INV-WF-091 | While a worker holds a run, it shall keep its machine from falling asleep by itself, with one program of the system for all its runs: `caffeinate` on macOS and `systemd-inhibit` on Linux. It shall stop that program when its last run has ended, and tell it to end with the worker's process. Where there is no such program the worker shall go on without it. (leases) | integration_test | packages/worker/src/machine-awake.test.ts |
| INV-WF-080 | When the handler of a step, a judge or a generated file has not ended within the step's `timeout`, or 24 hours when it gives none, the engine shall stop it, keep what it had cost, and report a failure step_timeout that is tried again like any other that may pass. The time it waited for room shall not count. (engine) | integration_test | packages/sdk/src/limits.test.ts |
| INV-WF-081 | When a replay asks for a name that the run's journal holds as a finished entry of another kind, the engine shall not use the saved value, and shall end the run as failed with a mistake of the workflow that gives the name and both kinds. The result that a workflow gave a deferred of its own is kept as a step and is not another kind. (journal) | integration_test | packages/sdk/src/mistakes.test.ts |
| INV-WF-082 | When a replay starts an entry that the run's journal has never held while a finished entry of the run has not been asked for, the control plane shall record one replay_diverged event for that attempt that names the new entry and the earliest finished one left out, the run's page and its diagnosis shall say so, and the run shall go on. Nothing shall be recorded of a run that has forgotten an entry, as one that was sent back or tries a failed step again has, nor where a replay of unchanged code can leave something out: the branches of a race that is decided, a step that a sibling's failure stopped, and a deferred that was answered twice. (engine) | integration_test | packages/sdk/src/diverged.test.ts |
| INV-WF-083 | When a workflow has no step under way or waiting for room and waits for no review, signal, timer or child run, the engine shall end its run as failed with workflow_stuck, which is not tried again and names the last finished entry it came to: after a minute when all of its code is blocked, and after an hour when a call or a clock of its own is out. That time shall start again after each step, and in a replay after each saved answer. Its compensations shall run. (engine) | integration_test | packages/sdk/src/limits.test.ts |
| INV-WF-084 | When a run has 5,000 entries that were not forgotten, notes included, the journal shall refuse to start another, naming the limit, and shall still start, finish and answer the ones it has. From 1,000 on, the run's diagnosis shall say how many there are. (journal) | integration_test | packages/application/src/control-plane/run-workflow/conformance.test.ts |
| INV-WF-092 | When a test replays a run's history through a workflow with `replayRun`, no step shall be carried out, and the answer shall name the earliest finished entry that was left out, what the workflow asks for next, and what the run would fail with. (engine) | integration_test | packages/sdk/src/replay-run.test.ts |
| INV-WF-093 | When a run is cancelled, terminated or timed out, no step of a compensation of its workflow shall be carried out, also when a step that was under way then fails. (engine) | integration_test | packages/sdk/src/effect-workflow.test.ts |

## Failure Modes

| ID | Description | Mitigation |
|-----|-------------|------------|
| - | A step calls a service that never answers: its worker renews the lease all the while, so only the step's timeout ends it (INV-WF-080). | - |
| - | A workflow waits between its steps for something that never comes: it would hold its worker for ever, so its run is ended (INV-WF-083). While another branch waits for a review, a signal, a timer or a child run, a call of its own that never answers still holds the worker. | - |
| - | A run that is cancelled still ends the step under way. When that step fails, the workflow has failed, so the code of its compensations begins, but no step of them is carried out (INV-WF-093). What undoes something therefore belongs in a step. | - |
| - | A run has 5,000 entries and asks for another: it fails, and a compensation can start no step either (INV-WF-084). | - |
| - | The worker dies during a step: the lease expires, the run is queued again, and only the steps under way are repeated (INV-WF-003). A paid call may then be made twice, which is why each step has an idempotency key. | - |
| - | A review is answered while the worker is putting the run down: the run is queued again at once (INV-WF-013). | - |
| - | A factory's workflow is changed while runs are under way: those runs keep their version, and wait in the queue while no worker lists it, so a factory names them in `previousWorkflows` (INV-WF-023, INV-WF-024). | - |
| - | A step that must not be retried failed: the run fails, and a person can run it again from that step (INV-WF-020). | - |
| - | A worker hangs while it has the GPU, and goes on after the others stopped counting it (INV-WF-068): its task then runs beside theirs until it ends. They count it again from its next renewal. | - |
| - | A machine sleeps all the same, as when its lid is closed (INV-WF-091): the lease runs out, the run goes back to the queue, and when the machine wakes, its worker stops the step that was under way (INV-WF-039). That step is done and paid for again. | - |
| - | `factorify with-gpu` is killed with SIGKILL: its command goes on in its own process group but no longer counts (INV-WF-069), so another task may start beside it on the GPU until it ends. | - |
| - | Code outside a step reads the clock or a random number: a replay may take another path and ask for other names. When it leaves out something finished, that is recorded and shown, but the run goes on and may do paid work again (INV-WF-082). When nothing is left out, or while code of the workflow's own is under way, it is not seen, so docs/WORKFLOWS.md forbids it. | - |

## Edge Cases

| ID | Description |
|-----|-------------|
| - | A passed run that nothing scored gives its arm the whole reward, as passing is all that is known of it. |
| - | An entry that started before X finished cannot have used X's value, so going back to X keeps it, even if it finished later. |
| - | A timer, signal or child run that was forgotten starts again: the timer runs from the beginning, the signal has to be sent again, and a new child run is created. |
| - | A verdict a workflow ignores still counts at the end: a later passing eval or an approval has to answer it. |
| - | An approval by the factory's rule answers an earlier verdict just as a person's does. |
| - | A step without needs takes no room in a worker queue. |
| - | Workers of different users, or in different containers, do not see each other, so a GPU they share is counted for each apart. |
| - | A step may keep notes, named `<step>##<key>`, while it is under way, such as the id of a job it paid for. They survive a crash, but are no progress for the retry limit, and a run cannot be sent back to one. |

## Retention

Entries follow the journal's retention in task-dispatch-invariants (INV-DISPATCH-024).

## Testing Strategy

## Traceability
Every test that proves an invariant carries a `// @spec INV-WF-NNN` comment on the line above its
`it(...)`.

The engine is tested against the in-memory journal, with no server. That journal and the control plane's
pass one suite of rules (INV-WF-071), so what a test of a workflow says holds in production. The control plane's half is tested
through its use cases on a real SQLite database. The worker's tests run its real loop against the real
control plane over HTTP, with commands that are small Node programs and an agent CLI replaced by a
script. The plan for a resource is pure and tested alone. The `*.e2e.test.ts` files of packages/worker and apps/cli
carry whole runs from the queue to their end, the latter with `factorify worker start` as a process that is
killed. In `machine-share.e2e.test.ts` several processes share the GPU of one machine instead, and one of
them is killed or hangs.
