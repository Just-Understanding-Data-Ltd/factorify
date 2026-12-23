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

**Total invariants**: 210

**By enforcement type**:

- integration_test: 210

**By subsystem**:

- run-lifecycle: 8
- cancellation: 3
- timeouts: 1
- signals: 7
- approvals: 8
- journal: 15
- child-runs: 6
- storage: 3
- import: 5
- switch: 1
- candidates: 2
- limits: 3
- isolation: 1
- answers: 2
- evidence: 1
- leases: 12
- workers: 7
- retries: 8
- worker-runtime: 15
- schedules: 10
- api-idempotency: 3
- retention: 2
- webhooks: 1
- events: 1
- queues: 7
- diagnosis: 1
- spend: 10
- updates: 1
- transcripts: 4
- access: 4
- leaving: 3
- waits: 7
- rewind: 4
- versions: 2
- capabilities: 1
- ending: 3
- worker-queues: 14
- files: 7
- agents: 5
- checks: 5
- engine: 7
