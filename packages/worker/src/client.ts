import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import {
  type Artifact,
  ArtifactSchema,
  type AskWaitInput,
  AskWaitReplySchema,
  type FinishRunInput,
  FinishRunReplySchema,
  type FinishStepInput,
  FinishStepReplySchema,
  type StopStepInput,
  StopStepReplySchema,
  type LeaveRunInput,
  LeaveRunReplySchema,
  type OpenRunInput,
  OpenRunSchema,
  type StartStepInput,
  StartStepReplySchema,
} from "@factorify/sdk/protocol";
import { Data, Effect, Option, Schedule, Schema } from "effect";
import {
  type ControlPlaneClientError,
  controlPlaneContracts,
  makeControlPlaneClient as makeCatalogClient,
  pathSegment,
  type UseCaseContract,
} from "@factorify/application/control-plane/catalog";
import {
  type AgentMessageCreateInput,
  type AgentStreamItemUpsertInput,
  ClaimSpendLimitsSchema,
  makeFactoryEventEnvelope,
  type FactoryEventPayloadValue,
  type FactoryEventType,
  isRetryableStatus,
  type SessionUpsertInput,
  type WorkerOAuthReport,
} from "@factorify/application/control-plane/worker";

const { enrichments, events, providers, runTranscripts, sessions, workers } = controlPlaneContracts;

export class WorkerClientError extends Data.TaggedError("WorkerClientError")<{
  /** The use case that was called, or what was done with a file. */
  readonly endpoint: string;
  /** Absent when no answer came. */
  readonly status?: number;
  readonly message: string;
  /** The worker cannot read the answer, or the control plane could not read the question: another try changes nothing. */
  readonly undecodable?: true;
}> {}

/** Whether the same call may succeed later. */
export const isTransient = ({ status, undecodable }: WorkerClientError): boolean => !undecodable && isRetryableStatus(status);

/** Repeat a call that is safe to repeat through a short outage of the control plane. The first wait is `baseMs`, and each one after it is twice as long. */
export const patiently = <A>(
  call: Effect.Effect<A, WorkerClientError>,
  { baseMs = 500, times = 4 }: { readonly baseMs?: number; readonly times?: number } = {},
): Effect.Effect<A, WorkerClientError> => Effect.retry(call, { schedule: Schedule.exponential(baseMs), times, while: isTransient });

/** How the outcome of paid work is repeated: about a minute at the 1 s default, so a short outage costs nothing. */
export const outcomeRetries = (baseMs = 1000) => ({ baseMs, times: 6 });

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
  spendLimits: Schema.optionalKey(ClaimSpendLimitsSchema),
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

/** What the agent bridge reads of a run's sessions. */
const SessionsSchema = Schema.Struct({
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
});

const MessagesSchema = Schema.Struct({
  messages: Schema.Array(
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

/** Where the control plane put a message in its session. */
const RecordedMessageSchema = Schema.Struct({ message: Schema.Struct({ turn_index: Schema.Number }) });

/** A run's conversations: every message, and the session each belongs to. */
export type Conversations = typeof SessionsSchema.Type & typeof MessagesSchema.Type;
export type AgentMessage = Conversations["messages"][number];
export type AgentSession = Conversations["sessions"][number];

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

/** A status that is not a success, with why the control plane refused when it said so. */
const refused = (endpoint: string, status: number, body: string): WorkerClientError => {
  const reason = Option.match(Schema.decodeUnknownOption(RefusalSchema)(body), { onNone: () => "", onSome: ({ error }) => `: ${error.slice(0, 500)}` });
  return new WorkerClientError({ endpoint, status, message: `HTTP ${status}${reason}` });
};

const asWorkerError = ({ reason, useCaseId: endpoint, status, text, message }: ControlPlaneClientError): WorkerClientError => {
  if (reason === "status") return refused(endpoint, status, text);
  return new WorkerClientError({ endpoint, message, ...(reason === "transport" ? {} : { undecodable: true }) });
};

/** The answer's body: the boundary for everything the worker reads. */
const decoded =
  <A>(schema: Schema.Decoder<A>, endpoint: string) =>
  (body: Schema.Json): Effect.Effect<A, WorkerClientError> =>
    Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError((error) => new WorkerClientError({ endpoint, message: `Invalid response: ${error.message}`, undecodable: true })),
    );

/** What a call takes besides what the client fills in. */
type InputOf<C extends UseCaseContract, Filled extends string = "workerId"> = Omit<C["input"]["Encoded"], Filled>;

export const makeControlPlaneClient = (cfg: {
  readonly baseUrl: string;
  readonly bearerToken: string;
  readonly workerId: string;
}) => {
  const { workerId } = cfg;
  const headers: Readonly<Record<string, string>> = cfg.bearerToken ? { authorization: `Bearer ${cfg.bearerToken}` } : {};
  // Looked up at each call: tests replace the global fetch.
  const catalog = makeCatalogClient({ baseUrl: cfg.baseUrl, headers, fetch: (url, init) => fetch(url, init) });

  const call = <C extends UseCaseContract>(entry: C, input: C["input"]["Encoded"], timeoutMs = 15_000) =>
    // The clock of the timeout starts anew when the call is tried again.
    Effect.suspend(() => catalog.call(entry, input, { signal: AbortSignal.timeout(timeoutMs) })).pipe(Effect.mapError(asWorkerError));

  /** For an answer that the worker does not read. */
  const send = <C extends UseCaseContract>(entry: C, input: C["input"]["Encoded"], timeoutMs?: number): Effect.Effect<void, WorkerClientError> =>
    Effect.asVoid(call(entry, input, timeoutMs));

  const read = <A, C extends UseCaseContract>(answer: Schema.Decoder<A>, entry: C, input: C["input"]["Encoded"], timeoutMs?: number): Effect.Effect<A, WorkerClientError> =>
    Effect.flatMap(call(entry, input, timeoutMs), ({ body }) => decoded(answer, entry.id)(body));

  /** A file's bytes, sent or read under one of this worker's runs, which is no use case of the catalog. */
  const transfer = <A>(
    { endpoint, place, query, timeoutMs }: { readonly endpoint: string; readonly place: ReadonlyArray<string>; readonly query: Readonly<Record<string, string>>; readonly timeoutMs: number },
    init: () => Promise<{ readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body?: Blob }>,
    answer: (response: Response) => Promise<A>,
  ): Effect.Effect<A, WorkerClientError> => {
    const parts = ["v1", "workers", workerId, "runs", ...place].map(pathSegment);
    if (parts.includes(undefined)) return Effect.fail(new WorkerClientError({ endpoint, message: `Not a path: ${place.join("/")}`, undecodable: true }));
    const url = `${cfg.baseUrl.replace(/\/+$/, "")}/${parts.join("/")}?${new URLSearchParams(query)}`;
    const heard = (response: Response): Promise<Effect.Effect<A, WorkerClientError>> =>
      response.ok ? answer(response).then((body) => Effect.succeed(body)) : response.text().then((text) => Effect.fail(refused(endpoint, response.status, text)));
    return Effect.tryPromise({
      try: (interrupted) =>
        init()
          .then((request) =>
            fetch(url, { ...request, headers: { ...headers, ...request.headers }, signal: AbortSignal.any([interrupted, AbortSignal.timeout(timeoutMs)]) }),
          )
          .then(heard),
      catch: (cause) => new WorkerClientError({ endpoint, message: cause instanceof Error ? cause.message : String(cause) }),
    }).pipe(Effect.flatten);
  };

  return {
    register: (worker: InputOf<typeof workers.registerWorker>) => send(workers.registerWorker, { workerId, ...worker }),

    heartbeat: (beat: InputOf<typeof workers.heartbeatWorker>) => send(workers.heartbeatWorker, { workerId, ...beat }),

    renewLease: (runId: string, attempt: number) => read(RenewLeaseResponseSchema, workers.renewWorkerLease, { workerId, runId, attempt }),

    /** The control plane leases by the capabilities this worker registered; `available` narrows them to those with room. */
    claim: (room: { readonly available: ReadonlyArray<string>; readonly noRoomFor?: ReadonlyArray<ReadonlyArray<string>> }) =>
      read(ClaimResponseSchema, workers.claimRun, { workerId, ...room }),

    openRun: (run: OpenRunInput) => read(OpenRunSchema, workers.openRun, { workerId, ...run }, JOURNAL_TIMEOUT_MS),
    startStep: (step: StartStepInput) => read(StartStepReplySchema, workers.startStep, { workerId, ...step }, JOURNAL_TIMEOUT_MS),
    finishStep: (step: FinishStepInput) => read(FinishStepReplySchema, workers.finishStep, { workerId, ...step }, JOURNAL_TIMEOUT_MS),
    stopStep: (step: StopStepInput) => read(StopStepReplySchema, workers.stopStep, { workerId, ...step }, JOURNAL_TIMEOUT_MS),
    askWait: (wait: AskWaitInput) => read(AskWaitReplySchema, workers.askWait, { workerId, ...wait }, JOURNAL_TIMEOUT_MS),
    leaveRun: (run: LeaveRunInput) => read(LeaveRunReplySchema, workers.leaveRun, { workerId, ...run }, JOURNAL_TIMEOUT_MS),
    finishRun: (run: FinishRunInput) => read(FinishRunReplySchema, workers.finishRun, { workerId, ...run }, JOURNAL_TIMEOUT_MS),

    /** Send a finished file through the control plane, for a worker with nowhere of its own to publish it. */
    uploadFile: (file: {
      readonly runId: string;
      readonly attempt: number;
      readonly name: string;
      readonly path: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly mimeType: string;
    }): Effect.Effect<Artifact, WorkerClientError> =>
      transfer(
        {
          endpoint: "upload-file",
          place: [file.runId, "files", file.name],
          query: { attempt: String(file.attempt) },
          timeoutMs: JOURNAL_TIMEOUT_MS + Math.ceil(file.bytes / MIN_UPLOAD_BYTES_PER_MS),
        },
        // A blob of a file is read as it is sent, so a large video never sits in memory.
        () => openAsBlob(file.path).then((body) => ({ method: "PUT", headers: { "content-type": file.mimeType, "x-artifact-sha256": file.sha256 }, body })),
        (response) => response.text(),
      ).pipe(Effect.flatMap(decoded(Schema.fromJsonString(ArtifactSchema), "upload-file"))),

    /** Tell of a file that this worker put into the artifacts folder or R2 itself. */
    recordFile: (file: InputOf<typeof workers.recordFile>) => send(workers.recordFile, { workerId, ...file }),

    /** The bytes of a published file, by the `file://` address a step was given, wherever the file is now. */
    readPublishedFile: ({ runId, attempt, uri }: { readonly runId: string; readonly attempt: number; readonly uri: string }): Effect.Effect<Uint8Array, WorkerClientError> =>
      transfer(
        { endpoint: "published-file", place: [runId, "published-file"], query: { attempt: String(attempt), uri }, timeoutMs: READ_FILE_TIMEOUT_MS },
        () => Promise.resolve({ method: "GET", headers: {} }),
        (response) => response.bytes(),
      ),

    /** Report how an attempt ended that the journal could not end, or what a stopped step had spent. */
    complete: (attempt: InputOf<typeof workers.completeStage>) => send(workers.completeStage, { workerId, ...attempt }),

    drain: (timeoutMs: number) => send(workers.drainWorker, { workerId }, timeoutMs),

    deregister: (timeoutMs: number) => send(workers.deregisterWorker, { workerId }, timeoutMs),

    /** This and the two below are refused once another attempt holds the run, for a caller that names its own attempt. */
    upsertSession: (session: SessionUpsertInput) => send(sessions.upsertSession, { workerId, ...session }),

    /** The messages first: the session of each is then among those read after them. */
    getConversations: (runId: string): Effect.Effect<Conversations, WorkerClientError> =>
      read(MessagesSchema, runTranscripts.listRunMessages, { runId }).pipe(
        Effect.flatMap(({ messages }) => Effect.map(read(SessionsSchema, sessions.listSessions, { runId }), (listed) => ({ ...listed, messages }))),
      ),

    postStreamEvent: (runId: string, item: AgentStreamItemUpsertInput) => send(runTranscripts.recordRunStreamItem, { workerId, ...item, runId }),

    /** The message gets its id here and not when it is sent, so whoever repeats this effect sends the same message. */
    postAgentMessage: (runId: string, message: AgentMessageCreateInput) =>
      Effect.map(
        read(RecordedMessageSchema, runTranscripts.recordRunMessage, { messageId: `msg_${randomUUID()}`, workerId, ...message, runId }),
        ({ message: { turn_index } }) => turn_index,
      ),

    upsertEnrichment: (runId: string, enrichment: InputOf<typeof enrichments.upsertRunEnrichment, "runId">) =>
      send(enrichments.upsertRunEnrichment, { ...enrichment, runId }),

    resolveProviderCredential: (providerId: string) => read(ProviderCredentialSchema, providers.resolveWorkerCredentials, { providerId }),

    listProviders: () => Effect.map(read(ProvidersSchema, providers.listProviders, {}), ({ providers }) => providers),

    pollOAuthFlows: () => read(OAuthPollSchema, providers.pollOAuthFlows, { workerId }),

    updateOAuthFlow: (report: WorkerOAuthReport) => send(providers.reportOAuthProgress, report),

    emitEvent: ({ eventType, payload }: { readonly eventType: FactoryEventType; readonly payload: Readonly<Record<string, FactoryEventPayloadValue>> }) =>
      send(events.ingestEvent, makeFactoryEventEnvelope({ eventType, source: "studio-worker", actor: `worker:${workerId}`, workerId, payload })),
  };
};

export type ControlPlaneClient = ReturnType<typeof makeControlPlaneClient>;
