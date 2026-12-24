# Documentation Index

The rules are written in `design/*.yml`. `pnpm docs:sync` makes these pages from them.

## Design Documents

| Name | Title | Status |
|------|-------|--------|
| [durable-execution-invariants](design/durable-execution-invariants.md) | Durable execution invariants | changing |
| [gepa-invariants](design/gepa-invariants.md) | GEPA invariants | changing |
| [task-dispatch-invariants](design/task-dispatch-invariants.md) | Task dispatch invariants | changing |
| [typed-workflow-invariants](design/typed-workflow-invariants.md) | Typed workflow invariants | changing |

## Invariant Summary

**Total invariants**: 297

**By enforcement type**:

- integration_test: 297

**By subsystem**:

- run-lifecycle: 9
- cancellation: 3
- timeouts: 1
- signals: 7
- approvals: 8
- journal: 15
- child-runs: 6
- storage: 5
- import: 5
- spend: 18
- switch: 1
- candidates: 4
- limits: 6
- isolation: 1
- answers: 2
- evidence: 5
- leases: 12
- workers: 8
- retries: 9
- worker-runtime: 17
- schedules: 10
- api-idempotency: 3
- retention: 4
- webhooks: 1
- events: 1
- queues: 10
- diagnosis: 1
- updates: 1
- transcripts: 4
- stopping: 6
- access: 4
- pacing: 5
- runs: 3
- arms: 1
- leaving: 4
- waits: 7
- rewind: 6
- versions: 2
- capabilities: 2
- ending: 3
- worker-queues: 14
- files: 12
- agents: 6
- checks: 18
- engine: 9
- supervision: 17
- notifications: 1
