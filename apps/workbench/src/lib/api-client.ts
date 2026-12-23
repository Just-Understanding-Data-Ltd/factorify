import { Effect, Option, Schema } from "effect";
import {
  controlPlaneContracts as cp,
  type ControlPlaneCallOptions,
  type ControlPlaneClientError,
  makeControlPlaneClient,
  type UseCaseContract,
} from "@factorify/application/control-plane/catalog";
import type { Remarks, ReviewVerdictSchema } from "@factorify/sdk/protocol";
import { WorkbenchApiError } from "@wb/domain/errors";
import { pinnedWorkflow } from "@wb/domain/run-entries";
import { attachmentUploadRequest } from "@wb/domain/upload";
import {
  AttachmentRefSchema,
  type AttachmentRef,
  type DashboardSnapshotData,
  type LatestWorkflowRun,
  type WorkflowHierarchyData,
} from "@wb/domain/types";

/** `call` leaves out what is undefined, so an optional field may be given as undefined. */
type UndefinedToo<T> = { readonly [K in keyof T]: Partial<Pick<T, K>> extends Pick<T, K> ? T[K] | undefined : T[K] };
type Input<C extends UseCaseContract> = UndefinedToo<C["input"]["Encoded"]>;

const toWorkbenchError = (path: string) => (error: ControlPlaneClientError) =>
  new WorkbenchApiError({
    status: error.status,
    message: error.reason === "transport" ? `Network error calling ${path}: ${error.message}` : error.message,
    path,
  });

/** The fields of a call, without those that are undefined and, for a read, the empty filters. */
const filled = (entry: UseCaseContract, input: object) =>
  Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && !(entry.http.method === "GET" && value === "")));

/** Looked up per call: tests, and the browser's own instrumentation, replace the global fetch. */
const controlPlane = () => makeControlPlaneClient({ baseUrl: "", fetch: (url, init) => fetch(url, init) });

/**
 * Call a use case and give the answer that its contract declares. The route, method and input come from
 * the control plane's own catalog too, so a call the server would refuse does not compile.
 */
export const ask = <C extends UseCaseContract, A extends object>(
  entry: C & { readonly output: Schema.Codec<A, object> },
  input: Input<C> & object,
  options?: ControlPlaneCallOptions,
): Effect.Effect<A, WorkbenchApiError> =>
  controlPlane()
    .ask<UseCaseContract, A>(entry, filled(entry, input), options)
    .pipe(Effect.mapError(toWorkbenchError(entry.http.path)), Effect.map(({ value }) => value));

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

/** The run list's filters as the pages hold them; a query string carries its flags and limit as text. */
type RunListParams = Omit<Input<typeof cp.runTelemetry.listRuns>, "rootsOnly" | "unannotatedOnly" | "limit"> & {
  readonly rootsOnly?: boolean | undefined;
  readonly unannotatedOnly?: boolean | undefined;
  readonly limit?: number | undefined;
};

/** What a reviewer says of a run. */
export interface ReviewAnswer extends Remarks {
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
export const listApprovals = () => ask(cp.approvals.listApprovals, {}).pipe(Effect.map((r) => r.approvals));
const listRunEntries = (runId: string) => ask(cp.runs.listRunEntries, { runId }).pipe(Effect.map((r) => r.entries));

export const loadDashboard = () =>
  Effect.all(
    {
      queues: ask(cp.queues.listQueues, {}),
      workers: ask(cp.workers.listWorkers, {}),
      factories: listFactories(),
      alerts: ask(cp.studio.listAlerts, {}),
      runs: ask(cp.runTelemetry.listRuns, { limit: "12" }),
      analytics: ask(cp.studio.getAnalytics, {}),
      runtime: ask(cp.studio.getRuntimeMetrics, {}),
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
      alerts: r.alerts.alerts,
      recentRuns: r.runs.runs,
      analytics: r.analytics,
      runtime: r.runtime.runtime,
      config: r.config.config,
      configWarnings: r.config.warnings,
      version: r.health.version ?? null,
      spendTodayMillicents: r.spend.summary.dailyUtcMillicents,
    })),
  );

export const listRuns = ({ rootsOnly, unannotatedOnly, limit = 30, ...filters }: RunListParams) =>
  ask(cp.runTelemetry.listRuns, {
    ...filters,
    rootsOnly: rootsOnly ? "true" : undefined,
    unannotatedOnly: unannotatedOnly ? "true" : undefined,
    limit: String(limit),
  });
/** A run with everything its page shows; a workflow's run also has its entries and, while it is queued, what keeps it from starting. */
export const getWorkflowHierarchy = (p: Input<typeof cp.runs.getRunHierarchy>) =>
  Effect.gen(function* () {
    const data: WorkflowHierarchyData = yield* ask(cp.runs.getRunHierarchy, p);
    const workflow = pinnedWorkflow(data.run.manifest_json);
    if (workflow === null) return data;
    const findings = data.run.status === "queued" ? ask(cp.runs.diagnoseRun, { runId: p.runId }).pipe(Effect.map((r) => r.findings)) : Effect.succeed([]);
    const read = yield* Effect.all({ entries: listRunEntries(p.runId), findings }, { concurrency: "unbounded" });
    return { ...data, workflowRun: { workflow, ...read } };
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

