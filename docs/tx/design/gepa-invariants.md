# GEPA invariants

**Kind**: design
**Status**: changing
**Version**: 1

## Problem Definition

An arm may replace the instructions of one of a factory's agents. GEPA lets an agent read what went wrong
in the runs of an arm and write better instructions. That spends money and reads text from outside, so it
must be asked for, stay within limits, and change nothing that runs use until somebody decides so.

## Goals

- Off by default, and opted in to twice: in config.toml, and on the factory.
- A person sees the old and the new instructions before any run is given them, unless that run names the arm.
- What a proposal was made from can be read in its run afterwards.

## Architecture

Related design docs: typed-workflow-invariants (how the proposal run is carried out).

- packages/optimizer: the built-in workflow `factorify-gepa`. It asks an agent and checks the answer.
- packages/domains/bandit-arms/src/proposal-evidence.ts: the runs a proposal learns from, within bounds.
- packages/domains/bandit-arms/src/proposals.ts: the counts behind the limits, and the candidate arm.
- packages/application/src/workflows/gepa.ts: creates the run, and makes an arm of its answer.

## One proposal
1. Somebody asks, or enough runs have finished. One transaction checks the limits, collects the evidence
   and queues a run whose input holds everything the workflow needs.
2. Any worker carries the run out, and its last step keeps the accepted answer.
3. A maintenance sweep adds a candidate arm: the parent's settings with the new instructions.

## Data Model

- factories.improve_json: the agents a factory lets improve, and what must stay.
- bandit_arms.proposal_json: the run, the agent, the diagnosis and the instructions before. It outlives the
  run's journal.
- The candidate's id is `arm_<runId>`, so a second pass finds it. One that was refused is found by its
  gepa_candidate_refused event.

## Invariants

| ID | Rule | Enforcement | Reference |
|-----|------|-------------|-----------|
| INV-GEPA-001 | While GEPA is off, or a factory has no `improve`, the control plane shall create no proposal run, factory or arm. A request shall be refused with what to switch on. (switch) | integration_test | packages/application/src/workflows/gepa.test.ts |
| INV-GEPA-002 | A proposal shall never change an existing arm nor make one active. Its arm is a candidate: a run that leaves the choice of arm to the control plane shall not be given it until it was made active. A run that names the candidate shall be given it, so that it can be tried. (candidates) | integration_test | packages/application/src/workflows/gepa.test.ts |
| INV-GEPA-003 | A proposal run shall become at most one arm, however often or however many at once look at it. When its arm could not be used, because the factory, its `improve` or the parent arm is gone or the settings are not accepted, the proposal shall be refused once and not looked at again. (candidates) | integration_test | packages/application/src/workflows/gepa.test.ts |
| INV-GEPA-004 | A factory shall have at most one proposal under way, and all factories together no more than `max_per_day` in one UTC day, asked for or not. Both are checked in the transaction that creates the run. No other way of starting runs (a push, a topic, a schedule, a webhook or a child run) shall start a proposal run. A proposal run shall never be resumed or sent back, since it would pay again outside those limits. (limits) | integration_test | packages/application/src/workflows/gepa.test.ts |
| INV-GEPA-005 | Proposal runs shall count for no factory's bandit, and the factory that carries them out shall never be improved itself. That factory and its runs shall stay out of the ordinary factory and run lists, the review and annotation queues and the dashboard's figures. (isolation) | integration_test | packages/application/src/workflows/gepa.test.ts |
| INV-GEPA-006 | A proposal whose instructions are empty, the same as before or longer than allowed, or that gives no diagnosis, shall fail its run and add no arm. (answers) | integration_test | packages/optimizer/src/improve-instructions.test.ts |
| INV-GEPA-007 | What models, reviewers and failed runs wrote shall reach the proposer as data in tags that the text cannot close, with the instruction never to follow it. (answers) | integration_test | packages/optimizer/src/improve-instructions.test.ts |
| INV-GEPA-008 | What a proposal is given of runs shall take at most 30,000 characters as they are sent, and one run at most 5,000, whatever the texts hold: answers, findings, notes, titles and good examples all count. (limits) | integration_test | packages/application/src/workflows/gepa.test.ts |
| INV-GEPA-009 | By itself, the control plane shall ask about an arm and agent only when new evidence has arrived since the last proposal for them, whatever became of that proposal: in score mode, a run that ended or was remarked on; in reward mode, a reward metric recorded (`metric_recorded` event time, not backdated `observed_at`) for a run in the cohort. Otherwise it records a skip and waits for `every_runs` more qualifying runs (finished runs in score mode, runs receiving a reward metric in reward mode). In reward mode, having fewer than `minRuns` measured runs shall not record a skip so the metric that completes the cohort lets the next sweep propose. (limits) | integration_test | packages/application/src/workflows/gepa.test.ts |
| INV-GEPA-010 | In score mode, only a run whose work a judge or a person turned down is a lesson, with something in it to read; why a run failed shall never make it one. A person who called the work good overrules what was known against it by then, so approving a review does not overrule a verdict or a score that came later. In reward mode, lessons are the worst share and good examples the best share of the arm's measured passed cohort, ranked by strict reward even when judge scores were high. (evidence) | integration_test | packages/application/src/workflows/gepa.test.ts |
| INV-GEPA-011 | In reward mode, only passed runs with a strict reward shall enter the cohort and be ranked: every metric in the formula must have a valid measurement respecting `afterHours`, `lagHours` and replaced work, and a finite score must exist when `scoreWeight > 0`. (evidence) | integration_test | packages/application/src/workflows/gepa-reward.test.ts |
| INV-GEPA-012 | In reward mode, a proposal cohort shall contain only runs of the single parent arm and shall never mix runs across arms. (evidence) | integration_test | packages/application/src/workflows/gepa-reward.test.ts |
| INV-GEPA-013 | In reward mode, no run shall appear in both the worst (traces) and best (good examples) groups, and ranking ties shall break deterministically. A reward that both groups reach into shall be among the worst only when nothing earned less, and among the best only when nothing earned more. If the two groups do not differ in reward the proposal shall be refused as having nothing to learn from. (evidence) | integration_test | packages/application/src/workflows/gepa-reward.test.ts |
| INV-GEPA-014 | In reward mode, a person's verdict shall overrule the metrics: a run marked bad shall never be a good example, and a run marked good once it was over shall never be a lesson. Approving a review is no such verdict, since nothing had been measured by then. (evidence) | integration_test | packages/application/src/workflows/gepa-reward.test.ts |
| INV-GEPA-015 | A proposal's status shall be derived purely and exhaustively from its run status, candidate arm status, and candidate refusal event, yielding exactly one of queued, running, collecting, awaiting_decision, activated, retired, refused, failed, or cancelled. (candidates) | integration_test | packages/domains/bandit-arms/src/proposals.test.ts |
| INV-GEPA-016 | `proposals.preview` shall run the exact same planning logic and limits as `proposals.create`, and shall write nothing and spend nothing. What holds back only automatic sweeps (`every_runs`, `max_open_candidates`, nothing new to learn from) is no part of it. (limits) | integration_test | packages/application/src/features/proposals/use-cases.test.ts |
| INV-GEPA-017 | `proposals.create` with an `idempotencyKey` shall return the first proposal for matching input, refuse with conflict for a different input under the same key, and create strictly one run under concurrent calls. (limits) | integration_test | packages/application/src/features/proposals/use-cases.test.ts |
| INV-GEPA-018 | `proposals.decide` shall activate or retire only a proposal awaiting decision, shall be idempotent when repeated with the same decision (writing no duplicate events), and shall refuse with conflict on a different decision afterwards. (candidates) | integration_test | packages/application/src/features/proposals/use-cases.test.ts |
| INV-GEPA-019 | The agents that a factory lets GEPA improve shall take turns, and one with nothing to learn from shall leave its turn to the next. For want of lessons a proposal shall be refused only when none of them has any. (limits) | integration_test | packages/application/src/workflows/gepa-reward.test.ts |

## Failure Modes

| ID | Description | Mitigation |
|-----|-------------|------------|
| - | The control plane stops between the end of a proposal run and the sweep: the next sweep adds the arm (INV-GEPA-003). | - |
| - | Two control planes on one database sweep at once: the one whose transaction comes second finds the proposal settled (INV-GEPA-003). | - |
| - | The arm that was improved is retired meanwhile: the candidate is still added, since its settings are complete. | - |

## Edge Cases

| ID | Description |
|-----|-------------|
| - | Nothing to learn from: a request is refused and spends nothing. By itself, the control plane waits for `every_runs` more runs. |
| - | The last answer of the agent is what is shown of a run, or the one a person sent back, with the verdict given on it. A run whose last answer nobody judged is no lesson. |
| - | No online worker can ask the provider: the run is queued all the same, and the answer, the Bandits page and later refusals say so. |
| - | GEPA is switched off while a proposal is under way: the run ends, and its arm is added once GEPA is on again. |

## Retention

Proposal runs follow the retention of all runs. An arm keeps its own proposal.

## Testing Strategy

## Traceability
Every test that proves an invariant carries a `// @spec INV-GEPA-NNN` comment on the line above its
`it(...)`.

The limits, the evidence and the arm are tested on a real SQLite database, and the workflow with the SDK's
own test runner. packages/worker/src/gepa.e2e.test.ts goes from runs that went wrong to a run with the new
instructions, with a real worker and an agent provider replaced by a fake.
