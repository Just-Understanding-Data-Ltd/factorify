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
- A person sees the old and the new instructions before any run uses them.
- What a proposal was made from can be read in its run afterwards.

## Architecture

Related design docs: typed-workflow-invariants (how the proposal run is carried out).

- packages/optimizer: the built-in workflow `factorify-gepa`. It asks an agent and checks the answer.
- packages/domains/bandit-arms/src/proposal-evidence.ts: the runs a proposal learns from, within bounds.
- packages/domains/bandit-arms/src/proposals.ts: the counts behind the limits, and the candidate arm.
- packages/application/src/control-plane/gepa.ts: creates the run, and makes an arm of its answer.

## One proposal
1. Somebody asks, or enough runs have finished. One transaction checks the limits, collects the evidence
   and queues a run whose input holds everything the workflow needs.
2. Any worker carries the run out, and its last step keeps the accepted answer.
3. A maintenance sweep adds a candidate arm: the parent's settings with the new instructions.

## Data Model

- factories.improve_json: the agents a factory lets improve, and what must stay.
- bandit_arms.proposal_json: the run, the agent, the diagnosis and the instructions before. It outlives the
  run's journal.
- The candidate's id is `arm_<runId>`, so a second pass finds it.

## Invariants

| ID | Rule | Enforcement | Reference |
|-----|------|-------------|-----------|
| INV-GEPA-001 | While GEPA is off, or a factory has no `improve`, the control plane shall create no proposal run, factory or arm. A request shall be refused with what to switch on. (switch) | integration_test | packages/application/src/control-plane/gepa.test.ts |
| INV-GEPA-002 | A proposal shall never change an existing arm nor make one active. Its arm is a candidate, and no new run uses a candidate until a person activates it or a benchmark promotes it. (candidates) | integration_test | packages/application/src/control-plane/gepa.test.ts |
| INV-GEPA-003 | A proposal run shall become at most one arm, however often or however many at once look at it. When its arm could not be used, because the factory, its `improve` or the parent arm is gone or the settings are not accepted, the proposal shall be refused once and not looked at again. (candidates) | integration_test | packages/application/src/control-plane/gepa.test.ts |
| INV-GEPA-004 | A factory shall have at most one proposal under way, and all factories together no more than `max_per_day` in one UTC day, asked for or not. Both are checked in the transaction that creates the run. (limits) | integration_test | packages/application/src/control-plane/gepa.test.ts |
| INV-GEPA-005 | Proposal runs shall count for no factory's bandit, and the factory that carries them out shall never be improved itself. (isolation) | integration_test | packages/application/src/control-plane/gepa.test.ts |
| INV-GEPA-006 | A proposal whose instructions are empty, the same as before or longer than allowed, or that gives no diagnosis, shall fail its run and add no arm. (answers) | integration_test | packages/optimizer/src/improve-instructions.test.ts |
| INV-GEPA-007 | What models, reviewers and failed runs wrote shall reach the proposer as data in tags that the text cannot close, with the instruction never to follow it. (answers) | integration_test | packages/optimizer/src/improve-instructions.test.ts |

## Failure Modes

| ID | Description | Mitigation |
|-----|-------------|------------|
| - | The control plane stops between the end of a proposal run and the sweep: the next sweep adds the arm (INV-GEPA-003). | - |
| - | The arm that was improved is retired meanwhile: the candidate is still added, since its settings are complete. | - |

## Edge Cases

| ID | Description |
|-----|-------------|
| - | Nothing to learn from: a request is refused and spends nothing. By itself, the control plane waits for `every_runs` more runs. |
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
