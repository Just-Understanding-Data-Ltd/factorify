# Stage execution invariants

**Kind**: design
**Status**: changing
**Version**: 1

## Problem Definition

A factory lists the stages of one kind of work. A stage says what does its work: an agent answering a
prompt, or a command. A run has to go through those stages in order on whatever workers are free, keep
what each stage made, survive a crash or a retry without paying for a stage twice, send poor work back
with the reason, wait for a person where the factory asks for one, and use each machine fully without
overloading it.

## Goals

- The control plane alone decides what a run does next; a worker does one stage and reports it.
- A finished stage is never repeated, unless a check or a person sends the run back past it.
- A worker takes on as much of each kind of work as its host has room for, and no more.

## Architecture

Related design docs: durable-execution-invariants (the run state machine, the journal, reviews) and
task-dispatch-invariants (claims, leases, retries).

- packages/domains/factories/src/stage-plan.ts: what a stage may say, prompts with {{placeholders}},
  and reading a verdict.
- packages/domains/factory-runs/src/stage-progress.ts: finished stages, rework and retry counts.
- packages/application/src/control-plane/run-stages.ts: `advance`. In one transaction it saves the
  stage a worker finished and moves the run on.
- packages/domains/hosts/src/lanes.ts: lanes, and how a lane's limit follows the host's load.
- apps/studio-worker/src: stages.ts does one stage, planned-run.ts asks for the next one, and
  lane-keeper.ts holds the slots.

## What a stage is given
A command reads one JSON object on stdin: runId, title, input (the run's payload), arm (its arm's
settings), results (stageId, output, artifact and score of each earlier stage), rubric, and after the
run was sent back review (the note) and previous (what the stage made before). It works in a folder
shared by all of the run's stages on that machine. What it prints is its result, up to 262,144
characters. It may print a JSON object with costMillicents and providerId to report what it spent.

A prompt names the same things: {{title}}, {{input.<name>}}, {{arm.<name>}}, {{stages.<id>}},
{{rubric}}, {{review}} and {{previous}}.

## Data Model

- factories.stages_json: stages may carry `run`, `capabilities`, `timeoutSec`, `rework` and `rewindTo`.
- factory_runs.manifest_json keeps `stagePlan`, the stages as they were when the run was created.
- workflow_journal holds one completed row per finished stage, keyed `stage:<runId>:<stageId>`.
- approval_gates holds a resolved row by `system:check` for each rework.

## Invariants

| ID | Rule | Enforcement | Reference |
|-----|------|-------------|-----------|
| INV-STAGE-001 | When a worker reports a finished stage, the control plane shall save its result, cost, score and file and move the run on in one transaction, and only for the worker holding the run's unexpired lease for that attempt. (stages) | integration_test | apps/studio-worker/src/planned-run.test.ts |
| INV-STAGE-002 | When a stage fails with a retryable failure, the next attempt shall start at that stage; stages already finished shall keep their first result and not run again. (stages) | integration_test | apps/studio-worker/src/planned-run.test.ts |
| INV-STAGE-003 | The retry limit shall count only failed and timed-out attempts since the run last finished a stage; an attempt that ended at a review, a rework or a hand-over shall not count. (stages) | integration_test | apps/studio-worker/src/planned-run.test.ts |
| INV-STAGE-004 | When an eval stage with `rework` scores below the factory's pass mark or reports a blocker, the control plane shall forget the results from the stage it names onwards and queue the run there with the verdict as the note, at most `times` times (default 2) since a person last sent the run back; after that it shall fail the run without starting a later stage. (checks) | integration_test | apps/studio-worker/src/planned-run.test.ts |
| INV-STAGE-005 | When no stage is left, the control plane shall fail the run if its last verdict turned the work down and nobody approved it since, and otherwise publish what its last stage that is neither an eval nor a review made. (checks) | integration_test | apps/studio-worker/src/planned-run.test.ts |
| INV-STAGE-006 | When a run reaches a human-review stage that its approval rule does not pass, the control plane shall suspend it and free its worker; after a rewind the stage named shall be given the reviewer's note and its previous result. (reviews) | integration_test | apps/studio-worker/src/planned-run.test.ts |
| INV-STAGE-007 | A worker shall never run more stages of one capability at once than that lane's limit; a run whose next lane is full or missing shall go back to the queue, so another worker can take it. (lanes) | integration_test | apps/studio-worker/src/planned-run.test.ts |
| INV-STAGE-008 | A lane's limit shall stay between one and its ceiling, rise by one only while all its slots are in use and the host has room, and halve when what it is bound by is full: memory for every lane, then the GPU, the processor or a provider's rate limit. (lanes) | integration_test | packages/domains/hosts/src/lanes.test.ts |
| INV-STAGE-009 | A score shall be optional: a run whose stages all end without an error passes, and an `auto_approve` review approves it, unless the eval stage has `requireScore` or `rework`, or the factory sets `autoApproveMinScore`. When the metric `score` is recorded later, the control plane shall make it the run's score and correct the arm's reward for a passed run, without changing the run's status. (checks) | integration_test | apps/studio-worker/src/planned-run.test.ts |

## Failure Modes

| ID | Description | Mitigation |
|-----|-------------|------------|
| - | The worker dies during a stage: the lease expires, the run is queued again, and only that stage is repeated. Prevented from repeating more by INV-STAGE-002. | - |
| - | A factory is edited while its runs are under way: each run keeps the stages it was created with (INV-DUR-006). | - |
| - | A prompt names something the run does not have: the stage fails with the name, rather than sending half a question. | - |
| - | A check can never be satisfied: the run stops once its reworks are used up (INV-STAGE-004). | - |

## Edge Cases

| ID | Description |
|-----|-------------|
| - | A passed run that nothing scored gives its arm the whole reward, as passing is all that is known of it. |
| - | A command that exits with 75 failed for now and may be retried; any other failure ends the run. |
| - | An eval stage without `rework` stops nothing until the run ends, so a reviewer can overrule it. |
| - | A stage without capabilities takes no lane. |

## Retention

Stage results follow the journal's retention in task-dispatch-invariants (INV-DISPATCH-024).

## Testing Strategy

## Traceability
Every test that proves an invariant carries a `// @spec INV-STAGE-NNN` comment on the line above its
`it(...)`.

The worker's tests run its real loop against the real control plane over HTTP, with commands that are
small Node programs and an agent CLI replaced by a script. The lane rules are pure and tested alone.
