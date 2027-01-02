import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { isPassingStatus } from "@factorify/media-core";
import {
  type Artifact,
  ArtifactSchema,
  type AskWaitInput,
  type FinishRunInput,
  type FinishStepInput,
  type StopStepInput,
  type LeaveRunInput,
  type OpenRunInput,
  type StartStepInput,
} from "@factorify/sdk/protocol";
import { Data, Effect, Option, Schedule, Schema, Struct } from "effect";
import {
  type AnswerOf,
  type ControlPlaneClientError,
  controlPlaneContracts,
  makeControlPlaneClient as makeCatalogClient,
  pathSegment,
  type UseCaseContract,
} from "@factorify/application/control-plane/catalog";
import {
  type AgentMessageCreateInput,
  type AgentStreamItemUpsertInput,
  makeFactoryEventEnvelope,
  type FactoryEventPayloadValue,
  type FactoryEventType,
  type SessionUpsertInput,
  transferTimeoutMs,
  type WorkerOAuthReport,
} from "@factorify/application/control-plane/worker";

const { enrichments, events, providers, runTranscripts, sessions, supervisors, workers } = controlPlaneContracts;

export class WorkerClientError extends Data.TaggedError("WorkerClientError")<{
  /** The use case that was called, or what was done with a file. */
  readonly endpoint: string;
  /** Absent when no answer came. */
  readonly status?: number;
  readonly message: string;
  /** Why the control plane refused, in its own words. */
  readonly reason?: string;
  /** The control plane could not read the question, so it was not sent, or this worker cannot read the answer. The same worker need not try again. */
  readonly undecodable?: "question" | "answer";
  /** The answer that this worker cannot read. Absent when it is not JSON, so not from a control plane. */
  readonly answer?: Schema.Json;
}> {}

/** Whether the same call may succeed later: a newer worker may be able to read the answer that this one cannot. */
export const isTransient = ({ status, undecodable }: WorkerClientError): boolean =>
  undecodable === undefined ? status === undefined || isPassingStatus(status) : undecodable === "answer";

/**
 * Repeat a call that is safe to repeat through a short outage of the control plane. The first wait is `baseMs`, and each
 * one after it is twice as long, up to eight times the first. An answer that this worker cannot read may be from
 * something between the two, such as a proxy. When it is JSON it is asked for twice more only: a newer control plane
 * gives the same every time. With `whenUnreadable: "fail"` it is not asked for again at all, as at the start, when the
 * address may be a wrong one.
 */
export const patiently = <A>(
  call: Effect.Effect<A, WorkerClientError>,
  { baseMs = 500, times = 4, whenUnreadable }: { readonly baseMs?: number; readonly times?: number; readonly whenUnreadable?: "fail" } = {},
): Effect.Effect<A, WorkerClientError> =>
  Effect.suspend(() => {
    let unreadable = 0;
    const isWorthAnother = (error: WorkerClientError) =>
      isTransient(error) && (error.undecodable === undefined || whenUnreadable !== "fail") && (error.answer === undefined || (unreadable += 1) <= 2);
    return Effect.retry(call, { schedule: Schedule.min([Schedule.exponential(baseMs), Schedule.spaced(8 * baseMs)]), times, while: isWorthAnother });
  });

/** How the outcome of paid work is repeated: about a minute at the 1 s default, so a short outage costs nothing. */
export const outcomeRetries = (baseMs = 1000) => ({ baseMs, times: 10 });

/** `attempts` numbers this attempt: renew and complete send it back, so a stale attempt is refused. */
export type ClaimedRun = NonNullable<AnswerOf<typeof workers.claimRun>["job"]>;

/** Finishing a run also publishes its result, which can upload text. */
const JOURNAL_TIMEOUT_MS = 60_000;
const READ_FILE_TIMEOUT_MS = 5 * 60_000;

/** A run's conversations: every message, and the session each belongs to. */
export type Conversations = Pick<AnswerOf<typeof sessions.listSessions>, "sessions"> & Pick<AnswerOf<typeof runTranscripts.listRunMessages>, "messages">;
export type AgentMessage = Conversations["messages"][number];
export type AgentSession = Conversations["sessions"][number];

export type ProviderCredential = AnswerOf<typeof providers.resolveWorkerCredentials>;
/** Only the parts of a provider that a worker reads, so a newer control plane may describe the rest in ways that this worker does not know. */
const listInstances = {
  ...providers.listProviders,
  output: Schema.Struct({
    providers: Schema.Array(
      providers.listProviders.output.fields.providers.value.mapFields(Struct.pick(["providerId", "protocol", "enabled", "binaryPath", "updatedAt"])),
    ),
  }),
};
/** Only what says whether a provider's model is down to its reserve. */
const listLimits = {
  ...providers.listProviders,
  output: Schema.Struct({
    providers: Schema.Array(
      providers.listProviders.output.fields.providers.value.mapFields(Struct.pick(["providerId", "defaultModel", "offered", "remaining", "reserve"])),
    ),
  }),
};
/** Only when each worker was last heard of, for the same reason. */
const listLastHeard = {
  ...workers.listWorkers,
  output: Schema.Struct({ workers: Schema.Array(workers.listWorkers.output.fields.workers.value.mapFields(Struct.pick(["worker_id", "last_heartbeat_at"]))) }),
};
/** Only the warnings a worker reads when registering, so an older control plane that sends none still works. */
const registerNotice = {
  ...workers.registerWorker,
  output: Schema.Struct({ warnings: Schema.optionalKey(Schema.Array(Schema.String)) }),
};
export type ProviderInstance = AnswerOf<typeof listInstances>["providers"][number];
export type ProviderLimitsView = AnswerOf<typeof listLimits>["providers"][number];
export type ProviderInstanceRef = NonNullable<AnswerOf<typeof providers.pollOAuthFlows>["instances"]>[number];

interface UploadFileInput {
  readonly runId: string;
  readonly attempt: number;
  readonly name: string;
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
}

const RefusalSchema = Schema.fromJsonString(Schema.Struct({ error: Schema.String }));

/** A status that is not a success, with why the control plane refused when it said so. */
const refused = (endpoint: string, status: number, body: string): WorkerClientError => {
  const reason = Option.getOrUndefined(Schema.decodeUnknownOption(RefusalSchema)(body))?.error.slice(0, 500);
  return new WorkerClientError({ endpoint, status, message: `HTTP ${status}${reason === undefined ? "" : `: ${reason}`}`, ...(reason === undefined ? {} : { reason }) });
};

const asWorkerError = ({ reason, useCaseId: endpoint, status, text, body, message }: ControlPlaneClientError): WorkerClientError => {
  if (reason === "status") return refused(endpoint, status, text);
  if (reason === "decode") return new WorkerClientError({ endpoint, message, undecodable: "answer", ...(body === undefined ? {} : { answer: body }) });
  return new WorkerClientError({ endpoint, message, ...(reason === "input" ? { undecodable: "question" } : {}) });
};

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Json));

/** The answer to an upload, which is not one of the calls that the catalog makes. */
const decodeUploaded = (text: string): Effect.Effect<Artifact, WorkerClientError> => {
  const unreadable = (answer?: Schema.Json) => ({ message }: Schema.SchemaError) =>
    new WorkerClientError({ endpoint: "upload-file", message: `Invalid response: ${message}`, undecodable: "answer", ...(answer === undefined ? {} : { answer }) });
  return Effect.flatMap(Effect.mapError(decodeJson(text), unreadable()), (body) => Effect.mapError(Schema.decodeUnknownEffect(ArtifactSchema)(body), unreadable(body)));
};

/** What a call takes besides what the client fills in. */
type InputOf<C extends UseCaseContract, Filled extends string = "workerId" | "instanceId"> = Omit<C["input"]["Encoded"], Filled>;

/** The attempt at a run that a call is about. */
export interface RunHeld {
  readonly runId: string;
  readonly attempt: number;
}

export const makeControlPlaneClient = (cfg: {
  readonly baseUrl: string;
  readonly bearerToken: string;
  readonly workerId: string;
}) => {
  const { workerId } = cfg;
  /** With it the control plane tells this process from another one that was given the same name. */
  const instanceId = randomUUID();
  const headers: Readonly<Record<string, string>> = cfg.bearerToken ? { authorization: `Bearer ${cfg.bearerToken}` } : {};
  // Looked up at each call: tests replace the global fetch.
  const catalog = makeCatalogClient({ baseUrl: cfg.baseUrl, headers, fetch: (url, init) => fetch(url, init) });

  /** The clock of the timeout starts anew when the call is tried again. */
  const within = <A>(timeoutMs = 15_000, attempt: (options: { readonly signal: AbortSignal }) => Effect.Effect<A, ControlPlaneClientError>) =>
    Effect.suspend(() => attempt({ signal: AbortSignal.timeout(timeoutMs) })).pipe(Effect.mapError(asWorkerError));

  const call = <C extends UseCaseContract>(entry: C, input: C["input"]["Encoded"], timeoutMs?: number) =>
    within(timeoutMs, (options) => catalog.call(entry, input, options));

  /** The answer, as its contract declares it. */
  const ask = <C extends UseCaseContract>(entry: C, input: C["input"]["Encoded"], timeoutMs?: number) =>
    Effect.map(within(timeoutMs, (options) => catalog.ask(entry, input, options)), ({ value }) => value);

  /** For an answer that the worker does not read. */
  const send = <C extends UseCaseContract>(entry: C, input: C["input"]["Encoded"], timeoutMs?: number): Effect.Effect<void, WorkerClientError> =>
    Effect.asVoid(call(entry, input, timeoutMs));

  /** A file's bytes, sent or read under one of this worker's runs, which is no use case of the catalog. */
  const transfer = <A>(
    { endpoint, place, query, timeoutMs }: { readonly endpoint: string; readonly place: ReadonlyArray<string>; readonly query: Readonly<Record<string, string>>; readonly timeoutMs: number },
    init: () => Promise<{ readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body?: Blob }>,
    answer: (response: Response) => Promise<A>,
  ): Effect.Effect<A, WorkerClientError> => {
    const parts = ["v1", "workers", workerId, "runs", ...place].map(pathSegment);
    if (parts.includes(undefined)) return Effect.fail(new WorkerClientError({ endpoint, message: `Not a path: ${place.join("/")}`, undecodable: "question" }));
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
    /** The control plane this asks. */
    baseUrl: cfg.baseUrl,

    register: (worker: InputOf<typeof workers.registerWorker>) =>
      Effect.map(ask(registerNotice, { workerId, instanceId, ...worker }), ({ warnings }) => warnings ?? []),

    /** When the control plane last heard of a worker of this name; undefined when it knows none. */
    lastHeard: () =>
      Effect.map(ask(listLastHeard, {}), (listed) => listed.workers.find(({ worker_id }) => worker_id === workerId)?.last_heartbeat_at),

    heartbeat: (beat: InputOf<typeof workers.heartbeatWorker>) => send(workers.heartbeatWorker, { workerId, instanceId, ...beat }),

    renewLease: (runId: string, attempt: number) => ask(workers.renewWorkerLease, { workerId, runId, attempt }),

    /** The control plane leases by the capabilities this worker registered; `available` narrows them to those with room. */
    claim: (room: { readonly available: ReadonlyArray<string>; readonly noRoomFor?: ReadonlyArray<ReadonlyArray<string>> }) =>
      ask(workers.claimRun, { workerId, instanceId, ...room }),

    openRun: (run: OpenRunInput) => ask(workers.openRun, { workerId, ...run }, JOURNAL_TIMEOUT_MS),
    startStep: (step: StartStepInput) => ask(workers.startStep, { workerId, ...step }, JOURNAL_TIMEOUT_MS),
    finishStep: (step: FinishStepInput) => ask(workers.finishStep, { workerId, ...step }, JOURNAL_TIMEOUT_MS),
    stopStep: (step: StopStepInput) => ask(workers.stopStep, { workerId, ...step }, JOURNAL_TIMEOUT_MS),
    askWait: (wait: AskWaitInput) => ask(workers.askWait, { workerId, ...wait }, JOURNAL_TIMEOUT_MS),
    leaveRun: (run: LeaveRunInput) => ask(workers.leaveRun, { workerId, ...run }, JOURNAL_TIMEOUT_MS),
    finishRun: (run: FinishRunInput) => ask(workers.finishRun, { workerId, ...run }, JOURNAL_TIMEOUT_MS),

    /** What the supervisor of a factory asks and does, each time as the launch of its that this worker holds. */
    readNews: (launch: RunHeld) => ask(supervisors.readNews, { workerId, ...launch }, JOURNAL_TIMEOUT_MS),
    readRun: (run: InputOf<typeof supervisors.readRun>) => ask(supervisors.readRun, { workerId, ...run }, JOURNAL_TIMEOUT_MS),
    stopSupervised: (stop: InputOf<typeof supervisors.stopSupervised>) => ask(supervisors.stopSupervised, { workerId, ...stop }),
    startSupervised: (launch: RunHeld) => send(supervisors.startSupervised, { workerId, ...launch }),
    recordChange: (change: InputOf<typeof supervisors.recordChange>) => ask(supervisors.recordChange, { workerId, ...change }),
    makeRunAgain: (again: InputOf<typeof supervisors.makeRunAgain>) => send(supervisors.makeRunAgain, { workerId, ...again }),
    tellPerson: (notice: InputOf<typeof supervisors.tellPerson>) => send(supervisors.tellPerson, { workerId, ...notice }),

    /** Send a finished file through the control plane, for a worker with nowhere of its own to publish it. */
    uploadFile: (file: UploadFileInput): Effect.Effect<Artifact, WorkerClientError> =>
      transfer(
        {
          endpoint: "upload-file",
          place: [file.runId, "files", file.name],
          query: { attempt: String(file.attempt) },
          timeoutMs: transferTimeoutMs(file.bytes),
        },
        // A blob of a file is read as it is sent, so a large video never sits in memory.
        () => openAsBlob(file.path).then((body) => ({ method: "PUT", headers: { "content-type": file.mimeType, "x-artifact-sha256": file.sha256 }, body })),
        (response) => response.text(),
      ).pipe(Effect.flatMap(decodeUploaded)),

    /** Tell of a file that this worker put into the artifacts folder or R2 itself. */
    recordFile: (file: InputOf<typeof workers.recordFile>) => send(workers.recordFile, { workerId, ...file }),

    /** Remove intermediate published files of this run from R2, local storage and artifact records, keeping only `keepUris` and attachments. */
    pruneFiles: (input: InputOf<typeof workers.pruneFiles>) => ask(workers.pruneFiles, { workerId, ...input }, JOURNAL_TIMEOUT_MS),

    /** Which of the working folders on this worker's disk may go, and the free disk it has to keep. */
    runFolders: (found: { readonly runIds: ReadonlyArray<string>; readonly freeGb: number }) => ask(workers.adviseRunFolders, { workerId, ...found }, JOURNAL_TIMEOUT_MS),

    /** The bytes of a published file, by the `file://` address a step was given, wherever the file is now. */
    readPublishedFile: ({ runId, attempt, uri }: { readonly runId: string; readonly attempt: number; readonly uri: string }): Effect.Effect<Uint8Array, WorkerClientError> =>
      transfer(
        { endpoint: "published-file", place: [runId, "published-file"], query: { attempt: String(attempt), uri }, timeoutMs: READ_FILE_TIMEOUT_MS },
        () => Promise.resolve({ method: "GET", headers: {} }),
        (response) => response.bytes(),
      ),

    /** Report how an attempt ended that the journal could not end, or what a stopped step had spent. */
    complete: (attempt: InputOf<typeof workers.completeStage>) => send(workers.completeStage, { workerId, ...attempt }),

    drain: (timeoutMs: number) => send(workers.drainWorker, { workerId, instanceId }, timeoutMs),

    deregister: (timeoutMs: number) => send(workers.deregisterWorker, { workerId, instanceId }, timeoutMs),

    /** This and the two below are refused once another attempt holds the run, for a caller that names its own attempt. */
    upsertSession: (session: SessionUpsertInput) => send(sessions.upsertSession, { workerId, ...session }),

    /** The messages first: the session of each is then among those read after them. */
    getConversations: (runId: string): Effect.Effect<Conversations, WorkerClientError> =>
      ask(runTranscripts.listRunMessages, { runId }).pipe(
        Effect.flatMap(({ messages }) => Effect.map(ask(sessions.listSessions, { runId }), (listed) => ({ ...listed, messages }))),
      ),

    postStreamEvent: (runId: string, item: AgentStreamItemUpsertInput) => send(runTranscripts.recordRunStreamItem, { workerId, ...item, runId }),

    /** The message gets its id here and not when it is sent, so whoever repeats this effect sends the same message. */
    postAgentMessage: (runId: string, message: AgentMessageCreateInput) =>
      Effect.map(
        ask(runTranscripts.recordRunMessage, { messageId: `msg_${randomUUID()}`, workerId, ...message, runId }),
        ({ message: { turn_index } }) => turn_index,
      ),

    upsertEnrichment: (runId: string, enrichment: InputOf<typeof enrichments.upsertRunEnrichment, "runId">) =>
      send(enrichments.upsertRunEnrichment, { ...enrichment, runId }),

    resolveProviderCredential: (providerId: string) => ask(providers.resolveWorkerCredentials, { providerId }),

    listProviders: () => Effect.map(ask(listInstances, {}), (answer) => answer.providers),

    listProviderLimits: () => Effect.map(ask(listLimits, {}), (answer) => answer.providers),

    pollOAuthFlows: () => ask(providers.pollOAuthFlows, { workerId }),

    updateOAuthFlow: (report: WorkerOAuthReport) => send(providers.reportOAuthProgress, report),

    emitEvent: ({ eventType, payload }: { readonly eventType: FactoryEventType; readonly payload: Readonly<Record<string, FactoryEventPayloadValue>> }) =>
      send(events.ingestEvent, makeFactoryEventEnvelope({ eventType, source: "studio-worker", actor: `worker:${workerId}`, workerId, payload })),
  };
};

export type ControlPlaneClient = ReturnType<typeof makeControlPlaneClient>;
