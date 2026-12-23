import { openAsBlob } from "node:fs";
import {
  type Artifact,
  ArtifactSchema,
  type AskWaitInput,
  type AskWaitReply,
  AskWaitReplySchema,
  type FinishRunInput,
  type FinishRunReply,
  FinishRunReplySchema,
  type FinishStepInput,
  type FinishStepReply,
  FinishStepReplySchema,
  type StopStepInput,
  type StopStepReply,
  StopStepReplySchema,
  type LeaveRunInput,
  type LeaveRunReply,
  LeaveRunReplySchema,
  type OpenRun,
  type OpenRunInput,
  OpenRunSchema,
  type StartStepInput,
  type StartStepReply,
  StartStepReplySchema,
} from "@factorify/sdk/protocol";
import { Data, Effect, Option, Schedule, Schema } from "effect";
import {
  type AgentMessageCreateInput,
  type AgentStreamItemUpsertInput,
  makeFactoryEventEnvelope,
  type FactoryEventPayloadValue,
  type FactoryEventType,
  isRetryableStatus,
  type SessionUpsertInput,
  type WorkerOAuthReport,
  type WorkerLoad,
} from "@factorify/application/control-plane/worker";

export class WorkerClientError extends Data.TaggedError("WorkerClientError")<{
  readonly endpoint: string;
  /** Absent when no answer came. */
  readonly status?: number;
  readonly message: string;
  /** The control plane answered with something this worker does not understand. */
  readonly undecodable?: true;
}> {}

/** Whether the same call may succeed later. */
export const isTransient = ({ status, undecodable }: WorkerClientError): boolean => !undecodable && isRetryableStatus(status);

/** Repeat a call that is safe to repeat through a short outage of the control plane. The first wait is `baseMs`, and each one after it is twice as long. */
export const patiently = <A>(
  call: Effect.Effect<A, WorkerClientError>,
  { baseMs = 500, times = 4 }: { readonly baseMs?: number; readonly times?: number } = {},
): Effect.Effect<A, WorkerClientError> => Effect.retry(call, { schedule: Schedule.exponential(baseMs), times, while: isTransient });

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
  /** What the first run in line needs, when this worker has it but no room for it now (absent from older servers). */
  passedOver: Schema.optionalKey(Schema.Array(Schema.String)),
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

/** Finishing a run also publishes its result, which can upload text. */
const JOURNAL_TIMEOUT_MS = 60_000;
const READ_FILE_TIMEOUT_MS = 5 * 60_000;
/** The slowest upload worth waiting for, on top of the usual timeout. */
const MIN_UPLOAD_BYTES_PER_MS = 500;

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
      metadata_json: Schema.optionalKey(Schema.String),
    }),
  ),
});

export type RunHierarchy = typeof RunHierarchySchema.Type;
export type AgentThread = RunHierarchy["agentThread"];
export type AgentSession = RunHierarchy["sessions"][number];

const ProviderCredentialSchema = Schema.Struct({
  providerId: Schema.String,
  protocol: Schema.optionalKey(Schema.String),
  authMode: Schema.Literals(["oauth", "api_key"]),
  apiKey: Schema.optionalKey(Schema.String),
  baseUrl: Schema.optionalKey(Schema.String),
  defaultModel: Schema.optionalKey(Schema.String),
  homePath: Schema.optionalKey(Schema.String),
  binaryPath: Schema.optionalKey(Schema.String),
});
export type ProviderCredential = typeof ProviderCredentialSchema.Type;

/** The parts of GET /v1/providers a worker reads. */
const ProvidersSchema = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({
      providerId: Schema.String,
      protocol: Schema.String,
      enabled: Schema.Boolean,
      binaryPath: Schema.NullOr(Schema.String),
      updatedAt: Schema.String,
    }),
  ),
});
export type ProviderInstance = (typeof ProvidersSchema.Type)["providers"][number];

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
  /** Absent from a control plane older than this. */
  instances: Schema.optionalKey(Schema.Array(Schema.Struct({ providerId: Schema.String, protocol: Schema.String, revision: Schema.String }))),
});
export type ProviderInstanceRef = NonNullable<(typeof OAuthPollSchema.Type)["instances"]>[number];

const RefusalSchema = Schema.fromJsonString(Schema.Struct({ error: Schema.String }));

/** Why the control plane refused a request, as ": reason", or nothing when it did not say. */
const refusalOf = (response: Response): Promise<string> =>
  response.text().then(
    (body) => Option.match(Schema.decodeUnknownOption(RefusalSchema)(body), { onNone: () => "", onSome: ({ error }) => `: ${error.slice(0, 500)}` }),
    () => "",
  );

export const makeControlPlaneClient = (cfg: {
  readonly baseUrl: string;
  readonly bearerToken: string;
  readonly workerId: string;
}) => {
  const root = cfg.baseUrl.replace(/\/$/, "");

  const own = (path: string): string => `/v1/workers/${encodeURIComponent(cfg.workerId)}/${path}`;
  const ofRun = (runId: string, path: string): string => `/v1/runs/${encodeURIComponent(runId)}/${path}`;

  /** Fails when no answer comes, or it breaks off. */
  const heard = <A>(endpoint: string, answer: (interrupted: AbortSignal) => Promise<A>): Effect.Effect<A, WorkerClientError> =>
    Effect.tryPromise({
      try: answer,
      catch: (cause) => new WorkerClientError({ endpoint, message: cause instanceof Error ? cause.message : String(cause) }),
    });

  /** Makes one request and fails with the HTTP status when the control plane refuses it. */
  const request = (
    path: string,
    timeoutMs: number,
    init: () => Promise<{ readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body?: string | Blob }>,
  ): Effect.Effect<Response, WorkerClientError> =>
    heard(path, (interrupted) =>
      init().then(({ headers, ...rest }) =>
        fetch(`${root}${path}`, {
          ...rest,
          headers: { ...(cfg.bearerToken ? { authorization: `Bearer ${cfg.bearerToken}` } : {}), ...headers },
          signal: AbortSignal.any([interrupted, AbortSignal.timeout(timeoutMs)]),
        }),
      ),
    ).pipe(
      Effect.flatMap((response) =>
        response.ok
          ? Effect.succeed(response)
          : Effect.promise(() => refusalOf(response)).pipe(
              Effect.flatMap((reason) =>
                Effect.fail(new WorkerClientError({ endpoint: path, status: response.status, message: `HTTP ${response.status}${reason}` })),
              ),
            ),
      ),
    );

  const send = (path: string, body?: object, timeoutMs = 15_000): Effect.Effect<Response, WorkerClientError> =>
    request(path, timeoutMs, () =>
      Promise.resolve(
        body === undefined
          ? { method: "GET", headers: {} }
          : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      ),
    );

  /** Decodes a JSON response: the boundary for everything the worker reads. */
  const decoded = <A>(schema: Schema.Decoder<A>, path: string, response: Effect.Effect<Response, WorkerClientError>): Effect.Effect<A, WorkerClientError> =>
    response.pipe(
      Effect.flatMap((response) => heard(path, () => response.text())),
      Effect.flatMap((text) =>
        Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
          Effect.mapError((error) => new WorkerClientError({ endpoint: path, message: `Invalid response: ${error.message}`, undecodable: true })),
        ),
      ),
    );

  const read = <A>(schema: Schema.Decoder<A>, path: string, body?: object, timeoutMs?: number): Effect.Effect<A, WorkerClientError> =>
    decoded(schema, path, send(path, body, timeoutMs));

  /** One of the operations a typed workflow's journal is made of. */
  const journal =
    <A, I extends object>(path: string, answer: Schema.Decoder<A>) =>
    (input: I): Effect.Effect<A, WorkerClientError> =>
      read(answer, own(path), input, JOURNAL_TIMEOUT_MS);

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
      /** The typed workflows it can carry out, as `name@version`. */
      readonly workflows?: ReadonlyArray<string>;
      /** It was already running, and only changed what it offers: when it was drained, it stays drained. */
      readonly refresh?: boolean;
    }) => post("/v1/workers/register", { workerId: cfg.workerId, ...params }),

    heartbeat: (params: {
      readonly inFlight: number;
      readonly cwnd: number;
      readonly rttEwmaMs?: number;
      readonly ramFreeGb: number;
      readonly swapUsedMb: number;
      readonly diskFreeGb: number;
      readonly load: WorkerLoad;
    }) => post(own("heartbeat"), params),

    /** Without leaseTtlSec the control plane renews for its configured [workers] lease TTL. */
    renewLease: (runId: string, attempt: number, leaseTtlSec?: number) =>
      read(
        RenewLeaseResponseSchema,
        own("renew-lease"),
        { runId, attempt, ...(leaseTtlSec !== undefined ? { leaseTtlSec } : {}) },
      ),

    /** The control plane leases by the capabilities this worker registered; `available` narrows them to those with room. */
    claim: (params: { readonly available: ReadonlyArray<string> }) =>
      read(ClaimResponseSchema, own("claim"), params),

    openRun: journal<OpenRun, OpenRunInput>("open-run", OpenRunSchema),
    startStep: journal<StartStepReply, StartStepInput>("start-step", StartStepReplySchema),
    finishStep: journal<FinishStepReply, FinishStepInput>("finish-step", FinishStepReplySchema),
    stopStep: journal<StopStepReply, StopStepInput>("stop-step", StopStepReplySchema),
    askWait: journal<AskWaitReply, AskWaitInput>("ask-wait", AskWaitReplySchema),
    leaveRun: journal<LeaveRunReply, LeaveRunInput>("leave-run", LeaveRunReplySchema),
    finishRun: journal<FinishRunReply, FinishRunInput>("finish-run", FinishRunReplySchema),

    /** Send a finished file through the control plane, for a worker with nowhere of its own to publish it. */
    uploadFile: (file: {
      readonly runId: string;
      readonly attempt: number;
      readonly name: string;
      readonly path: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly mimeType: string;
    }): Effect.Effect<Artifact, WorkerClientError> => {
      const path = own(`runs/${encodeURIComponent(file.runId)}/files/${encodeURIComponent(file.name)}?attempt=${file.attempt}`);
      return decoded(
        ArtifactSchema,
        path,
        // A blob of a file is read as it is sent, so a large video never sits in memory.
        request(path, JOURNAL_TIMEOUT_MS + Math.ceil(file.bytes / MIN_UPLOAD_BYTES_PER_MS), () =>
          openAsBlob(file.path).then((body) => ({
            method: "PUT",
            headers: { "content-type": file.mimeType, "x-artifact-sha256": file.sha256 },
            body,
          })),
        ),
      );
    },

    /** The bytes of a published file, by the `file://` address a step was given, wherever the file is now. */
    readPublishedFile: (file: { readonly runId: string; readonly attempt: number; readonly uri: string }): Effect.Effect<Uint8Array, WorkerClientError> => {
      const path = own(`runs/${encodeURIComponent(file.runId)}/published-file`);
      return send(`${path}?${new URLSearchParams({ attempt: String(file.attempt), uri: file.uri })}`, undefined, READ_FILE_TIMEOUT_MS).pipe(
        Effect.flatMap((response) => heard(path, () => response.bytes())),
      );
    },

    /** Report how an attempt ended that the journal could not end, or what a stopped step had spent. */
    complete: (payload: {
      readonly runId: string;
      readonly attempt: number;
      readonly stageId: string;
      readonly ok: boolean;
      readonly durationMs: number;
      readonly errorSignature?: string;
      readonly errorMessage?: string;
      readonly retryable?: boolean;
      readonly costMillicents?: number;
      readonly providerId?: string;
    }) => post(own("complete"), payload),

    drain: (timeoutMs: number) => post(own("drain"), {}, timeoutMs),

    deregister: (timeoutMs: number) => post(own("deregister"), {}, timeoutMs),

    upsertSession: (payload: SessionUpsertInput) => post("/v1/sessions", payload),

    getRunHierarchy: (runId: string) =>
      read(RunHierarchySchema, ofRun(runId, "hierarchy")),

    postStreamEvent: (runId: string, payload: AgentStreamItemUpsertInput) =>
      post(ofRun(runId, "stream-events"), payload),

    postAgentMessage: (runId: string, payload: AgentMessageCreateInput) =>
      post(ofRun(runId, "messages"), payload),

    upsertEnrichment: (
      runId: string,
      payload: {
        readonly enricherId: string;
        readonly artifactSha256?: string;
        readonly tags?: ReadonlyArray<string>;
        readonly itemsJson?: string;
        readonly featuresJson?: string;
      },
    ) => post(ofRun(runId, "enrichments"), payload),

    resolveProviderCredential: (providerId: string) =>
      read(ProviderCredentialSchema, "/v1/workers/credentials/resolve", { providerId }),

    listProviders: () => Effect.map(read(ProvidersSchema, "/v1/providers"), ({ providers }) => providers),

    pollOAuthFlows: (workerId: string) =>
      read(OAuthPollSchema, "/v1/workers/oauth/poll", { workerId }),

    updateOAuthFlow: (payload: WorkerOAuthReport) => post("/v1/workers/oauth/update", payload),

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
