import { type AttachmentRef, AttachmentRefSchema } from "@factorify/application/control-plane/schemas";
import { Effect, Option, Schema } from "effect";
import {
  type AnswerOf,
  controlPlaneContracts as cp,
  type ControlPlaneCallOptions,
  type ControlPlaneClientError,
  makeControlPlaneClient,
  type UseCaseContract,
} from "@factorify/application/control-plane/catalog";
import type { Remarks, ReviewVerdictSchema } from "@factorify/sdk/protocol";
import { WorkbenchApiError } from "@wb/lib/errors";
import { pinnedWorkflow } from "@wb/lib/run-entries";
import { attachmentUploadRequest } from "@wb/lib/upload";
import type { AgentConversation, DashboardSnapshotData, LatestWorkflowRun, WorkflowHierarchyData } from "@wb/lib/types";

/** `call` leaves out what is undefined, so an optional field may be given as undefined. */
type UndefinedToo<T> = { readonly [K in keyof T]: Partial<Pick<T, K>> extends Pick<T, K> ? T[K] | undefined : T[K] };
type Input<C extends UseCaseContract> = UndefinedToo<C["input"]["Encoded"]>;

const toWorkbenchError = (path: string) => (error: ControlPlaneClientError) =>
  new WorkbenchApiError({
    status: error.status,
    message: error.reason === "transport" ? `Network error calling ${path}: ${error.message}` : error.message,
    path,
  });

interface AskOptions extends Pick<ControlPlaneCallOptions, "headers"> {
  /** How long to wait for the answer. A form that is being sent stays open until then. */
  readonly minutes?: number;
}

const unanswered = ({ http: { method, path } }: UseCaseContract, minutes: number) => {
  const inTime = `The control plane did not answer within ${minutes === 1 ? "a minute" : `${minutes} minutes`}`;
  return new WorkbenchApiError({ status: 0, message: method === "GET" ? inTime : `${inTime}. It may have done it all the same, so look before you try again.`, path });
};

/** The fields of a call, without those that are undefined and, for a read, the empty filters. */
const filled = (entry: UseCaseContract, input: object) =>
  Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && !(entry.http.method === "GET" && value === "")));

/** Looked up per call: tests, and the browser's own instrumentation, replace the global fetch. */
const controlPlane = () => makeControlPlaneClient({ baseUrl: "", fetch: (url, init) => fetch(url, init) });

/**
 * Call a use case and give the answer that its contract declares. The route, method and input come from
 * the control plane's own catalog too, so a call the server would refuse does not compile.
 */
export const ask = <C extends UseCaseContract>(
  entry: C,
  input: Input<C> & object,
  { minutes = 1, ...options }: AskOptions = {},
): Effect.Effect<AnswerOf<C>, WorkbenchApiError> =>
  Effect.suspend(() => {
    const signal = AbortSignal.timeout(minutes * 60_000);
    return controlPlane()
      .ask<UseCaseContract & Pick<C, "output">>(entry, filled(entry, input), { ...options, signal })
      .pipe(
        Effect.mapError((error) => (error.reason === "transport" && signal.aborted ? unanswered(entry, minutes) : toWorkbenchError(entry.http.path)(error))),
        Effect.map(({ value }) => value),
      );
  });

const UploadResponseSchema = Schema.fromJsonString(Schema.Struct({ attachment: AttachmentRefSchema }));
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.String })));

/** The one route outside the catalog: an attachment is sent as raw bytes. */
export const uploadAttachment = (runId: string, file: File): Effect.Effect<AttachmentRef, WorkbenchApiError> =>
  Effect.gen(function* () {
    const { path, headers } = attachmentUploadRequest(runId, file);
    const { res, text } = yield* Effect.tryPromise({
      try: async () => {
        const res = await fetch(path, { method: "POST", headers, body: file });
        return { res, text: await res.text() };
      },
      catch: (cause) => new WorkbenchApiError({ status: 0, message: `Network error calling ${path}: ${String(cause)}`, path }),
    });
    if (!res.ok) {
      const message = Option.match(decodeErrorBody(text), { onNone: () => `Upload failed (${res.status})`, onSome: ({ error }) => error });
      return yield* new WorkbenchApiError({ status: res.status, message, path });
    }
    const { attachment } = yield* Schema.decodeUnknownEffect(UploadResponseSchema)(text).pipe(
      Effect.mapError((error) => new WorkbenchApiError({ status: res.status, message: `Unexpected response from ${path}: ${error.message}`, path })),
    );
    return attachment;
  });

/** The most characters of a file that is read as text: a page of a review's own, which the browser then holds twice. */
const MAX_TEXT_CHARS = 4 * 1024 * 1024;

/** A file of a run as text, by the address the control plane serves it at. */
export const readText = (path: string): Effect.Effect<string, WorkbenchApiError> =>
  Effect.gen(function* () {
    const { res, text } = yield* Effect.tryPromise({
      try: async () => {
        const res = await fetch(path);
        return { res, text: await res.text() };
      },
      catch: (cause) => new WorkbenchApiError({ status: 0, message: `Network error calling ${path}: ${String(cause)}`, path }),
    });
    if (!res.ok) {
      const message = Option.match(decodeErrorBody(text), { onNone: () => `The file could not be read (${res.status})`, onSome: ({ error }) => error });
      return yield* new WorkbenchApiError({ status: res.status, message, path });
    }
    if (text.length > MAX_TEXT_CHARS) return yield* new WorkbenchApiError({ status: 413, message: `The file takes ${text.length} characters; the most is ${MAX_TEXT_CHARS}`, path });
    return text;
  });

/** The run list's filters as the pages hold them; a query string carries its flags and limit as text. */
type RunListParams = Omit<Input<typeof cp.runTelemetry.listRuns>, "rootsOnly" | "limit"> & {
  readonly rootsOnly?: boolean | undefined;
  readonly limit: number;
};

/** What a reviewer says of a run. */
interface ReviewAnswer extends Remarks {
  readonly runId: string;
  readonly factoryId: string;
  /** The review it answers; null outside one. */
  readonly approvalId: string | null;
  readonly verdict: typeof ReviewVerdictSchema.Type;
  /** The step to send the run back to; where the review says when absent. */
  readonly to?: string | undefined;
}

/** Who a verdict given in the workbench is from. */
const REVIEWER = "operator";
const DECISIONS = { good: "approved", bad: "rejected", rewind: "rewind" } as const;

export const listFactories = () => ask(cp.factories.listFactories, {}).pipe(Effect.map((r) => r.factories));
/** The workspaces that runs belong to, the one with the newest run first. */
export const listWorkspaces = () => ask(cp.runTelemetry.listWorkspaces, {}).pipe(Effect.map((r) => r.workspaces));
const listRunEntries = (runId: string) => ask(cp.runs.listRunEntries, { runId }).pipe(Effect.map((r) => r.entries));

export const loadDashboard = () =>
  Effect.all(
    {
      queues: ask(cp.queues.listQueues, {}),
      workers: ask(cp.workers.listWorkers, {}),
      factories: listFactories(),
      runs: ask(cp.runTelemetry.listRuns, { limit: "8" }),
      analytics: ask(cp.studio.getAnalytics, {}),
      config: ask(cp.studio.getConfig, {}),
      spend: ask(cp.studio.getSpend, {}),
      health: ask(cp.admin.checkHealth, {}),
    },
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map((r): DashboardSnapshotData => ({
      queues: r.queues.queues,
      workers: r.workers.workers,
      factories: r.factories,
      recentRuns: r.runs.runs,
      analytics: r.analytics,
      config: r.config.config,
      configWarnings: r.config.warnings,
      version: r.health.version ?? null,
      spendTodayMillicents: r.spend.summary.dailyUtcMillicents,
    })),
  );

export const listRuns = ({ rootsOnly, limit, ...filters }: RunListParams) =>
  ask(cp.runTelemetry.listRuns, {
    ...filters,
    rootsOnly: rootsOnly ? "true" : undefined,
    limit: String(limit),
  });
/**
 * A run with everything its page shows but what its agents said and did, which is long and read by itself (`getConversation`).
 * A workflow's run also has its entries and, while it is queued, what keeps it from starting.
 */
export const getWorkflowHierarchy = ({ runId }: { readonly runId: string }) =>
  Effect.gen(function* () {
    const data: WorkflowHierarchyData = yield* ask(cp.runs.getRunHierarchy, { runId, withoutTranscript: true });
    const workflow = pinnedWorkflow(data.run.manifest_json);
    if (workflow === null) return data;
    const findings = data.run.status === "queued" ? ask(cp.runs.diagnoseRun, { runId }).pipe(Effect.map((r) => r.findings)) : Effect.succeed([]);
    const read = yield* Effect.all({ entries: listRunEntries(runId), findings }, { concurrency: "unbounded" });
    return { ...data, workflowRun: { workflow, ...read } };
  });

const transcript = (filter: Input<typeof cp.runTranscripts.listRunMessages>) =>
  Effect.all({ said: ask(cp.runTranscripts.listRunMessages, filter), did: ask(cp.runTranscripts.listRunStreamItems, filter) }, { concurrency: "unbounded" }).pipe(
    Effect.map(({ said: { messages }, did: { items } }): AgentConversation => ({ messages, items })),
  );
/**
 * One conversation: what was said in it, beginning with the one it was copied from, and what the agent did. When its
 * session is not known, it is all that the step said, or all of the run when the step said nothing.
 */
export const getConversation = ({ runId, sessionId, stageId }: { readonly runId: string; readonly sessionId?: string | undefined; readonly stageId?: string | undefined }) =>
  Effect.gen(function* () {
    if (!sessionId) {
      const ofStep = yield* transcript({ runId, stageId });
      return ofStep.messages.length > 0 || ofStep.items.length > 0 ? ofStep : yield* transcript({ runId });
    }
    const { messages, items } = yield* transcript({ runId, sessionId });
    const lastKept = new Map(messages.map(({ session_id, turn_index }) => [session_id, turn_index]));
    lastKept.delete(sessionId);
    const before = yield* Effect.forEach(lastKept, ([of, turn]) => Effect.map(ask(cp.runTranscripts.listRunStreamItems, { runId, sessionId: of }), (did) => did.items.filter((item) => item.turn_index < turn)), {
      concurrency: "unbounded",
    });
    return { messages, items: [...before.flat(), ...items] };
  });

/** The newest run of a factory with its entries, or null when that one is from before workflows were code. */
export const getLatestWorkflowRun = (factoryId: string) =>
  Effect.gen(function* () {
    const { runs } = yield* ask(cp.runTelemetry.listRuns, { factoryId, limit: "1" });
    const [run] = runs;
    if (run === undefined || pinnedWorkflow(run.manifest_json) === null) return { latest: null };
    const latest: LatestWorkflowRun = { run, entries: yield* listRunEntries(run.id) };
    return { latest };
  });

/** A verdict answers the review that waits. A note does not, and without a review either is a remark on the run. */
export const submitReview = ({ runId, factoryId, approvalId, verdict, to, ...remarks }: ReviewAnswer): Effect.Effect<{ readonly ok: true }, WorkbenchApiError> => {
  if (verdict === "note" || (approvalId === null && verdict !== "rewind")) {
    return ask(cp.annotations.createAnnotation, { runId, factoryId, verdict, reviewer: REVIEWER, ...remarks });
  }
  const { resolveApproval } = cp.approvals;
  if (approvalId === null) {
    return Effect.fail(new WorkbenchApiError({ status: 409, message: "Only a run that waits for its review can be sent back", path: resolveApproval.http.path }));
  }
  return ask(resolveApproval, { approvalId, decision: DECISIONS[verdict], reviewer: REVIEWER, rewindToStage: to, ...remarks });
};
export const answerComparison = (answer: Omit<Input<typeof cp.comparisons.answerComparison>, "reviewer">) =>
  ask(cp.comparisons.answerComparison, { ...answer, reviewer: REVIEWER });

export const listEvents = (filters: Omit<Input<typeof cp.events.eventLog>, "limit">) => ask(cp.events.eventLog, { ...filters, limit: "40" });
export const listAudit = (cursor?: string) => ask(cp.studio.listAudit, { cursor, limit: "30" });

