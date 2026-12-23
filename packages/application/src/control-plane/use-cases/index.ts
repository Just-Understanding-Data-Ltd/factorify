/**
 * Every control-plane use case, by area. This list is what the HTTP routes, the CLI and MCP serve:
 * a surface adapts transport to a use case and holds no logic of its own. Add a use case to its
 * area file and it is served everywhere.
 */
import type { RegisteredUseCase } from "../use-case";
import { adminUseCases } from "./admin";
import { annotationUseCases } from "./annotations";
import { approvalUseCases } from "./approvals";
import { banditUseCases } from "./bandits";
import { benchmarkUseCases } from "./benchmarks";
import { enrichmentUseCases } from "./enrichments";
import { eventUseCases } from "./events";
import { factoryUseCases } from "./factories";
import { proposalUseCases } from "./proposals";
import { providerUseCases } from "./providers";
import { queueUseCases } from "./queues";
import { quotaUseCases } from "./quotas";
import { refUseCases } from "./refs";
import { serviceAccountUseCases } from "./service-accounts";
import { runTelemetryUseCases } from "./run-telemetry";
import { runTranscriptUseCases } from "./run-transcripts";
import { runControlUseCases } from "./run-control";
import { runUseCases } from "./runs";
import { scheduleUseCases } from "./schedules";
import { sessionUseCases } from "./sessions";
import { studioUseCases } from "./studio";
import { webhookUseCases } from "./webhooks";
import { workerUseCases } from "./workers";
import { workflowSignalUseCases } from "./workflow-signals";

export * from "./admin";
export * from "./approvals";
export * from "./benchmarks";
export * from "./events";
export * from "./proposals";
export * from "./providers";
export * from "./queues";
export * from "./refs";
export * from "./run-telemetry";
export * from "./run-transcripts";
export * from "./run-control";
export * from "./runs";
export * from "./schedules";
export * from "./webhooks";
export * from "./workers";
export * from "./workflow-signals";

export const controlPlaneUseCases: ReadonlyArray<RegisteredUseCase> = [
  ...scheduleUseCases,
  ...runUseCases,
  ...runControlUseCases,
  ...runTranscriptUseCases,
  ...workflowSignalUseCases,
  ...studioUseCases,
  ...factoryUseCases,
  ...annotationUseCases,
  ...banditUseCases,
  ...proposalUseCases,
  ...quotaUseCases,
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
  ...benchmarkUseCases,
];
