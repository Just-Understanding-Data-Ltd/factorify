/**
 * Every control-plane use case, by area. This list is what the HTTP routes, the CLI and MCP serve:
 * a surface adapts transport to a use case and holds no logic of its own. Add a use case to the
 * list of its area and it is served everywhere.
 */
import type { RegisteredUseCase } from "./platform/use-case";
import { adminUseCases } from "./features/admin/use-cases";
import { annotationUseCases } from "./features/annotations/use-cases";
import { approvalUseCases } from "./features/approvals/use-cases";
import { banditUseCases } from "./features/bandits/use-cases";
import { benchmarkUseCases } from "./features/benchmarks/use-cases";
import { comparisonUseCases } from "./features/comparisons/use-cases";
import { economicsUseCases } from "./features/economics/use-cases";
import { enrichmentUseCases } from "./features/enrichments/use-cases";
import { eventUseCases } from "./features/events/use-cases";
import { factoryUseCases } from "./features/factories/use-cases";
import { proposalUseCases } from "./features/proposals/use-cases";
import { providerUseCases } from "./features/providers/use-cases";
import { queueUseCases } from "./features/queues/use-cases";
import { refUseCases } from "./features/refs/use-cases";
import { serviceAccountUseCases } from "./features/service-accounts/use-cases";
import { runTelemetryUseCases } from "./features/run-telemetry/use-cases";
import { runTranscriptUseCases } from "./features/run-transcripts/use-cases";
import { runControlUseCases } from "./features/runs/run-control";
import { runUseCases } from "./features/runs/use-cases";
import { scheduleUseCases } from "./features/schedules/use-cases";
import { sessionUseCases } from "./features/sessions/use-cases";
import { studioUseCases } from "./features/studio/use-cases";
import { supervisorUseCases } from "./features/supervisors/use-cases";
import { outboundWebhookUseCases } from "./features/outbound-webhooks/use-cases";
import { webhookUseCases } from "./features/webhooks/use-cases";
import { workspaceBudgetUseCases } from "./features/workspace-budgets/use-cases";
import { workerUseCases } from "./features/workers/use-cases";
import { workflowSignalUseCases } from "./features/workflow-signals/use-cases";

export * from "./features/admin/use-cases";
export * from "./features/approvals/use-cases";
export * from "./features/benchmarks/use-cases";
export * from "./features/events/use-cases";
export * from "./features/providers/use-cases";
export * from "./features/queues/use-cases";
export * from "./features/run-transcripts/use-cases";
export * from "./features/runs/run-control";
export * from "./features/runs/use-cases";
export * from "./features/schedules/use-cases";
export * from "./features/webhooks/use-cases";
export * from "./features/workers/use-cases";
export * from "./features/workflow-signals/use-cases";

export const controlPlaneUseCases: ReadonlyArray<RegisteredUseCase> = [
  ...scheduleUseCases,
  ...runUseCases,
  ...runControlUseCases,
  ...runTranscriptUseCases,
  ...workflowSignalUseCases,
  ...studioUseCases,
  ...factoryUseCases,
  ...supervisorUseCases,
  ...economicsUseCases,
  ...annotationUseCases,
  ...comparisonUseCases,
  ...banditUseCases,
  ...proposalUseCases,
  ...serviceAccountUseCases,
  ...enrichmentUseCases,
  ...runTelemetryUseCases,
  ...refUseCases,
  ...sessionUseCases,
  ...adminUseCases,
  ...eventUseCases,
  ...workerUseCases,
  ...queueUseCases,
  ...approvalUseCases,
  ...providerUseCases,
  ...webhookUseCases,
  ...outboundWebhookUseCases,
  ...workspaceBudgetUseCases,
  ...benchmarkUseCases,
];
