import { Data, Effect, Schema } from "effect";
import {
  type AgentProtocolKind,
  makeFactoryEventEnvelope,
  type FactoryEventPayloadValue,
  type FactoryEventType,
} from "@tx-agent-kit/application/control-plane/worker";

class WorkerClientError extends Data.TaggedError("WorkerClientError")<{
  readonly endpoint: string;
  readonly status?: number;
  readonly message: string;
}> {}

const ClaimedRunSchema = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  queue_id: Schema.String,
  arm_id: Schema.String,
  title: Schema.String,
  current_stage: Schema.String,
  manifest_json: Schema.String,
  /** Attempt number from claim; renew and complete send it back so a stale attempt is refused. */
  attempts: Schema.Number,
});
export type ClaimedRun = typeof ClaimedRunSchema.Type;

/** spendLimits is present only while the control plane enforces spend (absent from older servers). */
const ClaimResponseSchema = Schema.Struct({
  job: Schema.NullOr(ClaimedRunSchema),
  spendLimits: Schema.optionalKey(
    Schema.Struct({
      perRunMaxMillicents: Schema.NullOr(Schema.Number),
      allowedBilledProviders: Schema.Array(Schema.String),
      runSpentMillicents: Schema.Number,
    }),
  ),
});
/**
 * leaseTtlSec is the TTL the control plane granted; the worker renews within a third of it.
 * cancelRequested is true while the run holds a pending cancel request (absent from older servers).
 * The answer's leaseExpiresAt is not read: the worker times renewals from the TTL.
 */
const RenewLeaseResponseSchema = Schema.Struct({
  renewed: Schema.Boolean,
  leaseTtlSec: Schema.optionalKey(Schema.Number),
  cancelRequested: Schema.optionalKey(Schema.Boolean),
});

/** The parts of GET /v1/runs/:id/hierarchy the agent bridge reads. */
const RunHierarchySchema = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({
      session_id: Schema.String,
      protocol: Schema.String,
      provider_id: Schema.String,
      native_session_id: Schema.NullOr(Schema.String),
      parent_session_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
      forked_from_turn: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    }),
  ),
  agentThread: Schema.Array(
    Schema.Struct({
      session_id: Schema.String,
      stage_id: Schema.String,
      turn_index: Schema.Number,
      role: Schema.String,
      mode: Schema.String,
      content_text: Schema.String,
      attachments_json: Schema.String,
    }),
  ),
});

export type AgentThread = (typeof RunHierarchySchema.Type)["agentThread"];
export type AgentSession = (typeof RunHierarchySchema.Type)["sessions"][number];

const ProviderCredentialSchema = Schema.Struct({
  providerId: Schema.String,
  authMode: Schema.Literals(["oauth", "api_key"]),
  apiKey: Schema.optionalKey(Schema.String),
  baseUrl: Schema.optionalKey(Schema.String),
  defaultModel: Schema.optionalKey(Schema.String),
  homePath: Schema.optionalKey(Schema.String),
  binaryPath: Schema.optionalKey(Schema.String),
});
export type ProviderCredential = typeof ProviderCredentialSchema.Type;

const OAuthPollSchema = Schema.Struct({
  pendingFlows: Schema.Array(
    Schema.Struct({
      flowId: Schema.String,
      providerId: Schema.String,
      protocol: Schema.String,
      authMethod: Schema.String,
      binaryPath: Schema.NullOr(Schema.String),
      homePath: Schema.NullOr(Schema.String),
    }),
  ),
  submittedCodes: Schema.Array(Schema.Struct({ flowId: Schema.String, code: Schema.String })),
  cancelledFlowIds: Schema.Array(Schema.String),
});

export const makeControlPlaneClient = (cfg: {
  readonly baseUrl: string;
  readonly bearerToken: string;
  readonly workerId: string;
}) => {
  const root = cfg.baseUrl.replace(/\/$/, "");

  const clientError = (endpoint: string, message: string) => new WorkerClientError({ endpoint, message });

  /** Sends one request and fails with the HTTP status when the control plane refuses it. */
  const send = (path: string, body?: object, timeoutMs = 15_000): Effect.Effect<Response, WorkerClientError> =>
    Effect.tryPromise({
      try: () => {
        const headers: Record<string, string> = {};
        if (cfg.bearerToken) headers.authorization = `Bearer ${cfg.bearerToken}`;
        if (body !== undefined) headers["content-type"] = "application/json";
        return fetch(`${root}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
      },
      catch: (cause) => clientError(path, cause instanceof Error ? cause.message : String(cause)),
    }).pipe(
      Effect.filterOrFail(
        (response) => response.ok,
        (response) => new WorkerClientError({ endpoint: path, status: response.status, message: `HTTP ${response.status}` }),
      ),
    );

  /** Sends one request and decodes its JSON response: the boundary for everything the worker reads. */
  const read = <A>(schema: Schema.Decoder<A>, path: string, body?: object): Effect.Effect<A, WorkerClientError> =>
    send(path, body).pipe(
      Effect.flatMap((response) =>
        Effect.tryPromise({
          try: () => response.text(),
          catch: (cause) => clientError(path, cause instanceof Error ? cause.message : String(cause)),
        }),
      ),
      Effect.flatMap((text) =>
        Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
          Effect.mapError((error) => clientError(path, `Invalid response: ${error.message}`)),
        ),
      ),
    );

  /** For calls whose response body the worker never reads. */
  const post = (path: string, body: object, timeoutMs?: number): Effect.Effect<void, WorkerClientError> =>
    Effect.asVoid(send(path, body, timeoutMs));

  return {
    register: (params: {
      readonly hostSlug: string;
      readonly name: string;
      readonly capabilities: ReadonlyArray<string>;
      readonly maxConcurrency: number;
      readonly version: string;
    }) => post("/v1/workers/register", { workerId: cfg.workerId, ...params }),

    heartbeat: (params: {
      readonly inFlight: number;
      readonly cwnd: number;
      readonly rttEwmaMs?: number;
      readonly ramFreeGb: number;
      readonly swapUsedMb: number;
      readonly diskFreeGb: number;
    }) => post(`/v1/workers/${encodeURIComponent(cfg.workerId)}/heartbeat`, params),

    /** Without leaseTtlSec the control plane renews for its configured [workers] lease TTL. */
    renewLease: (runId: string, attempt: number, leaseTtlSec?: number) =>
      read(
        RenewLeaseResponseSchema,
        `/v1/workers/${encodeURIComponent(cfg.workerId)}/renew-lease`,
        { runId, attempt, ...(leaseTtlSec !== undefined ? { leaseTtlSec } : {}) },
      ),

    /** The control plane leases by the capabilities this worker registered, so claim sends none. */
    claim: () => read(ClaimResponseSchema, `/v1/workers/${encodeURIComponent(cfg.workerId)}/claim`, {}),

    complete: (payload: {
      readonly runId: string;
      readonly attempt: number;
      readonly stageId: string;
      readonly stageKind?: string;
      readonly ok: boolean;
      readonly durationMs: number;
      readonly errorSignature?: string;
      readonly errorMessage?: string;
      readonly costMillicents?: number;
      readonly providerId?: string;
      readonly artifactUri?: string;
      readonly artifactSha256?: string;
      readonly artifactMimeType?: string;
      readonly artifactBytes?: number;
      readonly rubricScore0to100?: number;
      readonly blockerCount?: number;
    }) => post(`/v1/workers/${encodeURIComponent(cfg.workerId)}/complete`, payload),

    drain: (timeoutMs: number) => post(`/v1/workers/${encodeURIComponent(cfg.workerId)}/drain`, {}, timeoutMs),

    deregister: (timeoutMs: number) => post(`/v1/workers/${encodeURIComponent(cfg.workerId)}/deregister`, {}, timeoutMs),

    upsertSession: (payload: {
      readonly sessionId: string;
      readonly runId: string;
      readonly stageId: string;
      readonly protocol: AgentProtocolKind;
      readonly providerId: string;
      readonly nativeSessionId: string;
      readonly workspacePath: string;
      readonly status: "active" | "completed" | "failed";
    }) => post("/v1/sessions", payload),

    getRunHierarchy: (runId: string) =>
      read(RunHierarchySchema, `/v1/runs/${encodeURIComponent(runId)}/hierarchy`),

    postStreamEvent: (
      runId: string,
      payload: {
        readonly itemId?: string;
        readonly sessionId: string;
        readonly stageId: string;
        readonly protocol?: string;
        readonly turnIndex?: number;
        readonly itemType: string;
        readonly status: "inProgress" | "completed" | "failed";
        readonly title: string;
        readonly detailText?: string;
        readonly payloadJson?: string;
        readonly appendDelta?: boolean;
        readonly durationMs?: number;
        readonly usedTokens?: number;
        readonly maxTokens?: number;
        readonly cachedTokens?: number;
        readonly reasoningTokens?: number;
      },
    ) =>
      post(`/v1/runs/${encodeURIComponent(runId)}/stream-events`, payload),

    postAgentMessage: (
      runId: string,
      payload: {
        readonly sessionId: string;
        readonly stageId: string;
        readonly role: "user" | "assistant" | "system";
        readonly mode?: "resume" | "fork" | "initial";
        readonly contentText: string;
        readonly attachmentsJson?: string;
        readonly metadataJson?: string;
      },
    ) =>
      post(`/v1/runs/${encodeURIComponent(runId)}/messages`, payload),

    upsertEnrichment: (
      runId: string,
      payload: {
        readonly enricherId: string;
        readonly artifactSha256?: string;
        readonly tags?: ReadonlyArray<string>;
        readonly itemsJson?: string;
        readonly featuresJson?: string;
      },
    ) => post(`/v1/runs/${encodeURIComponent(runId)}/enrichments`, payload),

    resolveProviderCredential: (providerId: string) =>
      read(ProviderCredentialSchema, "/v1/workers/credentials/resolve", { providerId }),

    pollOAuthFlows: (workerId: string) =>
      read(OAuthPollSchema, "/v1/workers/oauth/poll", { workerId }),

    updateOAuthFlow: (payload: {
      readonly flowId?: string;
      readonly status?: "pending" | "awaiting_url" | "awaiting_code" | "authenticated" | "failed" | "cancelled";
      readonly signInUrl?: string | null;
      readonly userCode?: string | null;
      readonly detailMessage?: string | null;
      readonly providerStatuses?: ReadonlyArray<{
        readonly providerId: string;
        readonly oauthStatus: "unknown" | "authenticated" | "unauthenticated" | "pending";
        readonly oauthAccount?: string | null;
      }>;
    }) => post("/v1/workers/oauth/update", payload),

    emitEvent: (input: {
      readonly eventType: FactoryEventType;
      readonly runId?: string;
      readonly factoryId?: string;
      readonly stageId?: string;
      readonly payload?: Readonly<Record<string, FactoryEventPayloadValue>>;
    }) =>
      post(
        "/v1/events/ingest",
        makeFactoryEventEnvelope({
          eventType: input.eventType,
          source: "studio-worker",
          actor: `worker:${cfg.workerId}`,
          workerId: cfg.workerId,
          ...(input.runId ? { runId: input.runId } : {}),
          ...(input.factoryId ? { factoryId: input.factoryId } : {}),
          ...(input.stageId ? { stageId: input.stageId } : {}),
          ...(input.payload ? { payload: input.payload } : {}),
        }),
      ),
  };
};

export type ControlPlaneClient = ReturnType<typeof makeControlPlaneClient>;
