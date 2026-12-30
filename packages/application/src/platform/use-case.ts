import { Effect, Schema } from "effect";
import type { ServiceAccounts } from "@domains/auth";
import type { AgentSessions, AgentTranscripts, ProviderCredentials } from "@domains/agents";
import type { Benchmarks, FactoryDefinitions, WebhookTriggers, WorkflowSchedules, WorkflowViews } from "@domains/factories";
import type { DurableWorkflow, R2S3Config, RunArtifacts, RunComparisons, RunComponents, RunEnrichments, RunHierarchy, RunList, RunMetrics, RunReviews, RunSpans, RunThroughput } from "@domains/factory-runs";
import type { Annotations, ReviewSettingsStore } from "@domains/annotations";
import type { WorkerRegistry } from "@domains/hosts";
import type { Alerts, AuditLog, OutboundWebhooks } from "@domains/audit";
import type { Arms } from "@domains/bandit-arms";
import type { Rubrics } from "@domains/rubrics";
import type { SpendLedger } from "@domains/spend";
import { type ControlPlaneError, refuse } from "@factorify/runtime";
import type { AlertNotifier, EventBus } from "./adapters";
import type { BackupRunner } from "../workflows/backup";
import type { ConfigStore } from "./config-store";
import type { Dispatch } from "../workflows/dispatch";
import type { SqliteDb } from "./db/sqlite";
import type { Instrumentation } from "./instrumentation";
import type { QueueAndonService } from "../workflows/queues-andon";
import type { RunWorkflow } from "../workflows/run-workflow";
import type { RuntimeMetricsTracker } from "./runtime-metrics";
import type { WebhookSender } from "./webhook-sender";
import {
  type ControlPlaneAuth,
  READ,
  type UseCaseContract,
  type UseCaseEffects,
  type UseCaseHttp,
  useCaseArea,
} from "./contract";

/** What the host knows of itself. */
export interface ControlPlaneBuild {
  /** The version of the code that is running, which the checkout it came from may be past. */
  readonly version: string;
  /** Whether the workbench's page is there to serve. It can be built while the control plane runs, so this looks each time. */
  readonly pageBuilt: () => boolean;
  /** What of the verticals it could not use when it started, and why. */
  readonly verticalProblems: ReadonlyArray<string>;
}

/**
 * Everything a control-plane use case may depend on. A use case names the part it needs with
 * `Pick<ControlPlaneDeps, ...>`, so a test hands it just those services (real ones on an in-memory
 * SQLite database, or fakes) and calls `run` directly: no HTTP server.
 */
export interface ControlPlaneDeps {
  readonly db: SqliteDb;
  readonly configStore: ConfigStore;
  readonly dispatch: Dispatch;
  readonly arms: Arms;
  readonly factoryDefinitions: FactoryDefinitions;
  readonly rubrics: Rubrics;
  readonly spendLedger: SpendLedger;
  readonly auditLog: AuditLog;
  readonly runList: RunList;
  readonly runComponents: RunComponents;
  readonly runThroughput: RunThroughput;
  readonly runEnrichments: RunEnrichments;
  readonly instrumentation: Instrumentation;
  readonly workflow: DurableWorkflow;
  readonly queueAndon: QueueAndonService;
  readonly runWorkflow: RunWorkflow;
  readonly schedules: WorkflowSchedules;
  readonly webhooks: WebhookTriggers;
  /** Who is told of what runs do, and what they were sent. */
  readonly outboundWebhooks: OutboundWebhooks;
  readonly webhookSender: WebhookSender;
  readonly providerCredentials: ProviderCredentials;
  readonly runtimeMetrics: RuntimeMetricsTracker;
  readonly bus: EventBus;
  readonly backup: BackupRunner;
  readonly artifactsRoot: string;
  readonly r2Config?: R2S3Config;
  readonly benchmarks: Benchmarks;
  readonly runHierarchy: RunHierarchy;
  readonly agentTranscripts: AgentTranscripts;
  readonly serviceAccounts: ServiceAccounts;
  readonly agentSessions: AgentSessions;
  readonly runMetrics: RunMetrics;
  readonly annotations: Annotations;
  readonly reviewSettings: ReviewSettingsStore;
  readonly runReviews: RunReviews;
  readonly runComparisons: RunComparisons;
  readonly workflowViews: WorkflowViews;
  readonly workerRegistry: WorkerRegistry;
  readonly alerts: Alerts;
  readonly notifier: AlertNotifier;
  readonly runArtifacts: RunArtifacts;
  readonly runSpans: RunSpans;
  readonly build: ControlPlaneBuild;
}

/**
 * Who the transport established the caller to be. A use case whose rules depend on it declares a
 * `caller` input field; the transport sets it and it wins over any field of that name in the request.
 * - `worker`: presented a worker Bearer token the control plane accepts.
 * - `operator`: anyone else.
 */
export const CallerSchema = Schema.Literals(["worker", "operator"]);
export type ControlPlaneCaller = typeof CallerSchema.Type;

interface UseCaseSpec<K extends keyof ControlPlaneDeps, I, E, O extends S & A, S extends object = object, A extends object = object>
  extends Omit<UseCaseContract, "http" | "input" | "output"> {
  readonly http: UseCaseHttp<S>;
  readonly input: Schema.Codec<I, E>;
  /** What `run` returns has to fit it. */
  readonly output: Schema.Codec<A, object>;
  /** The services it uses. `run` receives exactly these, so a test supplies only them. */
  readonly deps: ReadonlyArray<K>;
  readonly run: (deps: Pick<ControlPlaneDeps, K>, input: I) => Effect.Effect<O, ControlPlaneError>;
}

/** A use case with its input type erased, as the registry and the transport adapters see it. */
export interface RegisteredUseCase {
  readonly id: string;
  readonly area: string;
  readonly summary: string;
  readonly auth: ControlPlaneAuth;
  readonly alsoFor?: "workers" | "anyone";
  readonly http: UseCaseHttp;
  readonly effects: UseCaseEffects;
  readonly deps: ReadonlyArray<keyof ControlPlaneDeps>;
  readonly input: Schema.Top;
  /**
   * Decode raw transport input (HTTP path and body, CLI flags, MCP arguments) with the use case's schema, then run it.
   * Only the fields that its contract declares come out, and an answer that is not as declared is a failure.
   */
  readonly execute: (deps: ControlPlaneDeps, raw: object) => Effect.Effect<UseCaseOutcome, ControlPlaneError>;
}

/** What a use case returned, with the HTTP status that result answers with. */
export interface UseCaseOutcome {
  readonly output: object;
  readonly httpStatus: number;
}

type ControlPlaneUseCase<K extends keyof ControlPlaneDeps, I, E, O extends S & A, S extends object = object, A extends object = object> =
  UseCaseSpec<K, I, E, O, S, A> & RegisteredUseCase;

/** Decode transport input once, before the typed use case runs. */
export const decodeUseCaseInput = <I, E>(
  id: string,
  schema: Schema.Codec<I, E>,
  raw: object,
): Effect.Effect<I, ControlPlaneError> =>
  Schema.decodeUnknownEffect(schema)(raw).pipe(
    Effect.mapError((error) => refuse("bad_request", `${id}: ${error.message}`)),
  );

/** Define a control-plane use case: the one place its logic lives, whichever surface calls it. */
export const useCase = <K extends keyof ControlPlaneDeps, I, E, O extends S & A, S extends object = object, A extends object = object>(
  spec: UseCaseSpec<K, I, E, O, S, A>,
): ControlPlaneUseCase<K, I, E, O, S, A> => {
  const declared = (answer: O): Effect.Effect<A, ControlPlaneError> =>
    Schema.decodeUnknownEffect(spec.output)(answer).pipe(
      Effect.mapError((error) => refuse("external_error", `${spec.id}: the answer is not as declared: ${error.message}`)),
    );
  return {
    ...spec,
    area: useCaseArea(spec.id),
    effects: spec.effects ?? READ,
    execute: (deps, raw) =>
      decodeUseCaseInput(spec.id, spec.input, raw).pipe(
        Effect.flatMap((input) => spec.run(deps, input)),
        Effect.flatMap((answer) =>
          Effect.map(declared(answer), (output) => ({ output, httpStatus: spec.http.status?.(answer) ?? spec.http.successStatus ?? 200 })),
        ),
      ),
  };
};

export { refuse };
