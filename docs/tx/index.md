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

**Total invariants**: 361

**By enforcement type**:

- integration_test: 361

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
- leases: 13
- workers: 8
- retries: 12
- worker-runtime: 18
- schedules: 10
- api-idempotency: 3
- retention: 4
- webhooks: 6
- events: 1
- queues: 10
- diagnosis: 1
- updates: 1
- transcripts: 4
- stopping: 8
- access: 4
- pacing: 6
- runs: 3
- arms: 1
- workspaces: 5
- leaving: 4
- waits: 8
- rewind: 7
- versions: 3
- capabilities: 3
- ending: 3
- worker-queues: 14
- files: 33
- agents: 13
- checks: 19
- engine: 11
- supervision: 20
- notifications: 1
- reviews: 4
- layers: 4
