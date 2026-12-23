import { Effect, Schema } from "effect";
import type { ServiceAccounts } from "@factorify/auth";
import type { AgentSessions, AgentTranscripts, ProviderCredentials, ProviderQuotas } from "@factorify/agents";
import type { Benchmarks, WebhookTriggers, WorkflowSchedules, WorkflowViews } from "@factorify/factories";
import type { RunArtifacts, RunComparisons, RunEnrichments, RunHierarchy, RunMetrics, RunReviews, RunSpans } from "@factorify/factory-runs";
import type { Annotations, ReviewSettingsStore } from "@factorify/annotations";
import type { WorkerRegistry } from "@factorify/hosts";
import type { Alerts } from "@factorify/audit";
import type { EventBus, R2S3Config } from "./adapters";
import type { BackupRunner } from "./backup";
import type { ConfigStore } from "./config-store";
import type { EnterpriseRepo } from "./db/enterprise-repo";
import type { ExecutionRepo } from "./db/execution-repo";
import type { SqliteDb } from "./db/sqlite";
import type { TelemetryRepo } from "./db/telemetry-repo";
import type { Instrumentation } from "./instrumentation";
import type { QueueAndonService } from "./queues-andon";
import type { RunWorkflow } from "./run-workflow";
import type { RuntimeMetricsTracker } from "./runtime-metrics";
import { ControlPlaneError } from "./schemas";
import type { SqliteWorkflowOrchestrator } from "./workflow-engine";
import {
  type ControlPlaneAuth,
  type UseCaseContract,
  type UseCaseEffects,
  type UseCaseHttp,
  useCaseArea,
  useCaseEffects,
} from "./catalog/contract";

/** What the host knows of itself. */
export interface ControlPlaneBuild {
  /** The version of the code that is running, which the checkout it came from may be past. */
  readonly version: string;
  /** Whether the workbench's page is there to serve. It can be built while the control plane runs, so this looks each time. */
  readonly pageBuilt: () => boolean;
}

/**
 * Everything a control-plane use case may depend on. A use case names the part it needs with
 * `Pick<ControlPlaneDeps, ...>`, so a test hands it just those services (real ones on an in-memory
 * SQLite database, or fakes) and calls `run` directly: no HTTP server.
 */
export interface ControlPlaneDeps {
  readonly db: SqliteDb;
  readonly configStore: ConfigStore;
  readonly execRepo: ExecutionRepo;
  readonly telRepo: TelemetryRepo;
  readonly enterpriseRepo: EnterpriseRepo;
  readonly enrichmentRepo: RunEnrichments;
  readonly instrumentation: Instrumentation;
  readonly workflow: SqliteWorkflowOrchestrator;
  readonly queueAndon: QueueAndonService;
  readonly runWorkflow: RunWorkflow;
  readonly schedules: WorkflowSchedules;
  readonly webhooks: WebhookTriggers;
  readonly providerCredentials: ProviderCredentials;
  readonly runtimeMetrics: RuntimeMetricsTracker;
  readonly bus: EventBus;
  readonly backup: BackupRunner;
  readonly artifactsRoot: string;
  readonly r2Config?: R2S3Config;
  readonly benchmarks: Benchmarks;
  readonly runHierarchy: RunHierarchy;
  readonly agentTranscripts: AgentTranscripts;
  readonly providerQuotas: ProviderQuotas;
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
  readonly runArtifacts: RunArtifacts;
  readonly runSpans: RunSpans;
  readonly build: ControlPlaneBuild;
}

/**
 * Who the transport established the caller to be. A use case whose rules depend on it declares a
 * `caller` input field; the transport sets it and it wins over any field of that name in the request.
 * - `worker`: presented a worker Bearer token the control plane accepts.
 * - `local`: presented none, and the control plane requires none (it is bound to loopback without a
 *   worker token), so the caller may act as a worker.
 * - `operator`: anyone else.
 */
export const CallerSchema = Schema.Literals(["worker", "local", "operator"]);
export type ControlPlaneCaller = typeof CallerSchema.Type;

export const mayActAsWorker = (caller: ControlPlaneCaller): boolean => caller !== "operator";

interface UseCaseSpec<K extends keyof ControlPlaneDeps, I, E, O extends S, S extends object = object>
  extends Omit<UseCaseContract, "http" | "input"> {
  readonly http: UseCaseHttp<S>;
  readonly input: Schema.Codec<I, E>;
  /** The services it uses. `run` receives exactly these, so a test supplies only them. */
  readonly deps: ReadonlyArray<K>;
  /**
   * Checked on the raw input before it is decoded, so for example a missing record answers 404
   * whatever the body holds. It decodes whatever it reads.
   */
  readonly precondition?: (deps: Pick<ControlPlaneDeps, K>, raw: object) => Effect.Effect<void, ControlPlaneError>;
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
   * The precondition `execute` starts with, alone, for a transport that must reshape its input
   * before `execute`: a missing record then still answers 404 rather than a complaint about the rest.
   */
  readonly checkPrecondition: (deps: ControlPlaneDeps, raw: object) => Effect.Effect<void, ControlPlaneError>;
  /** Decode raw transport input (HTTP path and body, CLI flags, MCP arguments) with the use case's schema, then run it. */
  readonly execute: (deps: ControlPlaneDeps, raw: object) => Effect.Effect<UseCaseOutcome, ControlPlaneError>;
}

/** What a use case returned, with the HTTP status that result answers with. */
export interface UseCaseOutcome {
  readonly output: object;
  readonly httpStatus: number;
}

type ControlPlaneUseCase<K extends keyof ControlPlaneDeps, I, E, O extends S, S extends object = object> =
  UseCaseSpec<K, I, E, O, S> & RegisteredUseCase;

/** Decode transport input once, before the typed use case runs. */
export const decodeUseCaseInput = <I, E>(
  id: string,
  schema: Schema.Codec<I, E>,
  raw: object,
): Effect.Effect<I, ControlPlaneError> =>
  Schema.decodeUnknownEffect(schema)(raw).pipe(
    Effect.mapError((error) => new ControlPlaneError({ code: "bad_request", message: `${id}: ${error.message}` })),
  );

/**
 * A whole-number input such as a `?limit=` query value, which arrives as a string over HTTP and a
 * number from the CLI or MCP. SQLite refuses a fractional LIMIT, so the value is rounded down;
 * anything absent, not finite or not positive gives the fallback.
 */
export const positiveWholeNumber = (raw: string | number | null | undefined, fallback: number): number => {
  if (raw === null || raw === undefined) return fallback;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Define a control-plane use case: the one place its logic lives, whichever surface calls it. */
export const useCase = <K extends keyof ControlPlaneDeps, I, E, O extends S, S extends object = object>(
  spec: UseCaseSpec<K, I, E, O, S>,
): ControlPlaneUseCase<K, I, E, O, S> => {
  const checkPrecondition = (deps: ControlPlaneDeps, raw: object) => spec.precondition?.(deps, raw) ?? Effect.void;
  return {
    ...spec,
    area: useCaseArea(spec.id),
    effects: useCaseEffects(spec),
    checkPrecondition,
    execute: (deps, raw) =>
      checkPrecondition(deps, raw).pipe(
        Effect.andThen(decodeUseCaseInput(spec.id, spec.input, raw)),
        Effect.flatMap((input) => spec.run(deps, input)),
        Effect.map((output) => ({
          output,
          httpStatus: spec.http.status?.(output) ?? spec.http.successStatus ?? 200,
        })),
      ),
  };
};

/** A failure to yield, or to give `Effect.fail`. */
export const refuse = (code: ControlPlaneError["code"], message: string): ControlPlaneError => new ControlPlaneError({ code, message });

/** A domain service's failure as the control plane's error, keeping its code. */
export const fromDomainError = ({ code, message }: Pick<ControlPlaneError, "code" | "message">): ControlPlaneError =>
  refuse(code, message);
