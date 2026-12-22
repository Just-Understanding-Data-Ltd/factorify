import { Context, Effect, Layer, Option, Schema } from "effect";
import {
  controlPlaneContracts as cp,
  type ControlPlaneCallOptions,
  type ControlPlaneClientError,
  makeControlPlaneClient,
  type UseCaseContract,
} from "@factorify/application/control-plane/catalog";
import { RunEntrySchema } from "@factorify/sdk/protocol";
import { resolveApprovalBody } from "@wb/domain/approval";
import { WorkbenchApiError } from "@wb/domain/errors";
import { pinnedWorkflow, shownForReview } from "@wb/domain/run-entries";
import { RUN_WAITING_FOR_HUMAN } from "@wb/domain/run-status";
import { attachmentUploadRequest } from "@wb/domain/upload";
import {
  AlertRowSchema,
  AnnotationAlignmentSchema,
  ApiAckResponseSchema,
  ApprovalRowSchema,
  AttachmentRefSchema,
  AuditPageSchema,
  BanditArmRowSchema,
  BenchmarkCaseAddedSchema,
  BenchmarkPromoteResultSchema,
  BenchmarkRunResultSchema,
  BenchmarkSuiteCreatedSchema,
  BenchmarkSuiteDetailViewSchema,
  BenchmarkSuiteSummarySchema,
  ConfigResponseSchema,
  CreateBanditArmResponseSchema,
  DashboardAnalyticsSchema,
  EventsPageSchema,
  FactoryRowSchema,
  GepaAskedSchema,
  GepaStateSchema,
  ProviderCredentialViewSchema,
  ProviderOAuthFlowResponseSchema,
  ProviderPacingSchema,
  ProviderResponseSchema,
  QueueRowSchema,
  ResumeRunResponseSchema,
  RunDetailResponseSchema,
  RunEnrichmentRowSchema,
  RunHierarchyResponseSchema,
  RunsPageDataSchema,
  RuntimeMetricsSchema,
  ScheduleTriggerResponseSchema,
  SchedulesListDataSchema,
  SessionRowSchema,
  WebhookCreatedSchema,
  WebhookResponseSchema,
  WebhookTestResultSchema,
  WebhookTriggerViewSchema,
  WorkerRowSchema,
  type AnnotationViewConfig,
  type AttachmentUploaded,
  type BanditsPageData,
  type DashboardSnapshotData,
  type LatestWorkflowRun,
  type RunDetailData,
  type WorkflowDetailViewConfig,
  type WorkflowHierarchyData,
} from "@wb/domain/types";

const FactoriesResponse = Schema.Struct({ factories: Schema.Array(FactoryRowSchema) });
const ApprovalsResponse = Schema.Struct({ approvals: Schema.Array(ApprovalRowSchema) });
const WorkersResponse = Schema.Struct({ workers: Schema.Array(WorkerRowSchema) });
const EntriesResponse = Schema.Struct({ entries: Schema.Array(RunEntrySchema) });
const SpendResponse = Schema.Struct({ summary: Schema.Struct({ dailyUtcMillicents: Schema.Number }) });
/** Without a version from a control plane that is older than this page. */
const HealthResponse = Schema.Struct({ version: Schema.optionalKey(Schema.String) });

/** `call` leaves out what is undefined, so an optional field may be given as undefined. */
type UndefinedToo<T> = { readonly [K in keyof T]: Partial<Pick<T, K>> extends Pick<T, K> ? T[K] | undefined : T[K] };
type Input<C extends UseCaseContract> = UndefinedToo<C["input"]["Encoded"]>;

const toWorkbenchError = (path: string) => (error: ControlPlaneClientError) =>
  new WorkbenchApiError({
    status: error.status,
    message: error.reason === "transport" ? `Network error calling ${path}: ${error.message}` : error.message,
    path,
  });

/**
 * Call a use case and decode its answer with `schema`. The route, method and input type come from
 * the control plane's own catalog, so a call the server would refuse does not compile. Fields that
 * are undefined, and empty filters of a read, are left out.
 */
const call = <C extends UseCaseContract, A>(
  schema: Schema.Decoder<A>,
  entry: C,
  input: Input<C> & object,
  options?: ControlPlaneCallOptions,
): Effect.Effect<A, WorkbenchApiError> => {
  const isRead = entry.http.method === "GET";
  const sent = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined && !(isRead && value === "")),
  );
  const path = entry.http.path;
  // Looked up per call: tests, and the browser's own instrumentation, replace the global fetch.
  return makeControlPlaneClient({ baseUrl: "", fetch: (url, init) => fetch(url, init) })
    .call<UseCaseContract>(entry, sent, options)
    .pipe(
      Effect.mapError(toWorkbenchError(path)),
      Effect.flatMap(({ status, body }) =>
        Schema.decodeUnknownEffect(schema)(body).pipe(
          Effect.mapError(
            (error) => new WorkbenchApiError({ status, message: `Unexpected response from ${path}: ${error.message}`, path }),
          ),
        ),
      ),
    );
};

const UploadResponseSchema = Schema.fromJsonString(Schema.Struct({ attachment: AttachmentRefSchema }));
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.String })));

/** The one route outside the catalog: an attachment is sent as raw bytes. */
const uploadAttachment = (runId: string, file: File): Effect.Effect<AttachmentUploaded, WorkbenchApiError> =>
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
    return { ok: true as const, attachment };
  });

/** The run list's filters as the pages hold them; a query string carries its flags and limit as text. */
type RunListParams = Omit<Input<typeof cp.runTelemetry.listRuns>, "rootsOnly" | "unannotatedOnly" | "limit"> & {
  readonly rootsOnly?: boolean | undefined;
  readonly unannotatedOnly?: boolean | undefined;
  readonly limit?: number | undefined;
};

const QUEUE_ACTIONS = { pause: cp.queues.pauseQueue, resume: cp.queues.resumeQueue, drain: cp.queues.drainQueue } as const;

const makeClient = () => {
  const listFactories = () => call(FactoriesResponse, cp.factories.listFactories, {}).pipe(Effect.map((r) => r.factories));
  const listApprovals = () => call(ApprovalsResponse, cp.approvals.listApprovals, {}).pipe(Effect.map((r) => r.approvals));

  const listWorkers = () => call(WorkersResponse, cp.workers.listWorkers, {}).pipe(Effect.map((r) => r.workers));
  const listRunEntries = (runId: string) => call(EntriesResponse, cp.runs.listRunEntries, { runId }).pipe(Effect.map((r) => r.entries));

  return {
    loadDashboard: () =>
      Effect.all(
        {
          queues: call(Schema.Struct({ queues: Schema.Array(QueueRowSchema) }), cp.queues.listQueues, {}),
          workers: listWorkers(),
          factories: listFactories(),
          alerts: call(Schema.Struct({ alerts: Schema.Array(AlertRowSchema) }), cp.studio.listAlerts, {}),
          approvals: listApprovals(),
          runs: call(RunsPageDataSchema, cp.runTelemetry.listRuns, { limit: "12" }),
          analytics: call(DashboardAnalyticsSchema, cp.studio.getAnalytics, {}),
          runtime: call(Schema.Struct({ runtime: Schema.NullOr(RuntimeMetricsSchema) }), cp.studio.getRuntimeMetrics, {}),
          config: call(ConfigResponseSchema, cp.studio.getConfig, {}),
          spend: call(SpendResponse, cp.studio.getSpend, {}),
          health: call(HealthResponse, cp.admin.checkHealth, {}),
        },
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map((r): DashboardSnapshotData => ({
          queues: r.queues.queues,
          workers: r.workers,
          factories: r.factories,
          alerts: r.alerts.alerts,
          approvals: r.approvals,
          recentRuns: r.runs.runs,
          totalRuns: r.runs.totalCount,
          analytics: r.analytics,
          runtime: r.runtime.runtime,
          config: r.config.config,
          configWarnings: r.config.warnings ?? [],
          version: r.health.version ?? null,
          spendTodayMillicents: r.spend.summary.dailyUtcMillicents,
        })),
      ),

    listRuns: ({ rootsOnly, unannotatedOnly, limit = 30, ...filters }: RunListParams) =>
      call(RunsPageDataSchema, cp.runTelemetry.listRuns, {
        ...filters,
        rootsOnly: rootsOnly ? "true" : undefined,
        unannotatedOnly: unannotatedOnly ? "true" : undefined,
        limit: String(limit),
      }),
    /** A run with everything its page shows; a workflow's run also has its entries and the workers. */
    getWorkflowHierarchy: (p: Input<typeof cp.runs.getRunHierarchy>) =>
      Effect.gen(function* () {
        const data: WorkflowHierarchyData = yield* call(RunHierarchyResponseSchema, cp.runs.getRunHierarchy, p);
        const workflow = pinnedWorkflow(data.run.manifest_json);
        if (workflow === null) return data;
        const read = yield* Effect.all({ entries: listRunEntries(p.runId), workers: listWorkers() }, { concurrency: "unbounded" });
        return { ...data, workflowRun: { workflow, ...read } };
      }),
    /** The newest run of a factory with its entries, or null when that one is from before workflows were code. */
    getLatestWorkflowRun: (factoryId: string) =>
      Effect.gen(function* () {
        const { runs } = yield* call(RunsPageDataSchema, cp.runTelemetry.listRuns, { factoryId, limit: "1" });
        const [run] = runs;
        if (run === undefined || pinnedWorkflow(run.manifest_json) === null) return { latest: null };
        const latest: LatestWorkflowRun = { run, entries: yield* listRunEntries(run.id) };
        return { latest };
      }),
    getRunDetail: (runId: string) =>
      Effect.gen(function* () {
        const { detail, enrich } = yield* Effect.all(
          {
            detail: call(RunDetailResponseSchema, cp.runs.getRun, { runId }),
            enrich: call(Schema.Struct({ enrichments: Schema.Array(RunEnrichmentRowSchema) }), cp.enrichments.listRunEnrichments, { runId }),
          },
          { concurrency: "unbounded" },
        );
        const inReview = detail.run.status === RUN_WAITING_FOR_HUMAN && pinnedWorkflow(detail.run.manifest_json) !== null;
        const toReview = inReview ? shownForReview(yield* listRunEntries(runId)) : [];
        const data: RunDetailData = { ...detail, enrichments: enrich.enrichments, toReview };
        return data;
      }),
    uploadAttachment,
    saveWorkflowView: (factoryId: string, config: WorkflowDetailViewConfig) =>
      call(ApiAckResponseSchema, cp.factories.saveWorkflowView, { ...config, factoryId }),
    resetWorkflowView: (factoryId: string) => call(ApiAckResponseSchema, cp.factories.resetWorkflowView, { factoryId }),
    resumeRun: (p: Input<typeof cp.runs.resumeRun>) =>
      call(ResumeRunResponseSchema, cp.runs.resumeRun, {
        ...p,
        invalidateDownstream: p.invalidateDownstream ?? true,
        attachmentIds: p.attachmentIds?.length ? p.attachmentIds : undefined,
      }),
    sendWorkflowSignal: (p: Input<typeof cp.workflowSignals.sendRunSignal>) => call(ApiAckResponseSchema, cp.workflowSignals.sendRunSignal, p),
    compactSession: (p: Input<typeof cp.runTranscripts.compactRunSession>) => call(ApiAckResponseSchema, cp.runTranscripts.compactRunSession, p),

    createQueue: (p: Input<typeof cp.queues.createQueue>) => call(ApiAckResponseSchema, cp.queues.createQueue, p),
    queueAction: (queueId: string, action: keyof typeof QUEUE_ACTIONS) => call(ApiAckResponseSchema, QUEUE_ACTIONS[action], { queueId }),
    pushCsv: (queueId: string, factoryId: string, csv: string) =>
      call(ApiAckResponseSchema, cp.queues.pushCsvToQueue, { queueId, factoryId, csv }, { headers: { "Content-Type": "text/csv" } }),
    drainWorker: (workerId: string) => call(ApiAckResponseSchema, cp.workers.drainWorker, { workerId }),
    ackAlert: (alertId: string) => call(ApiAckResponseSchema, cp.studio.acknowledgeAlert, { alertId }),
    backupDb: () => call(ApiAckResponseSchema, cp.admin.backupDatabase, {}),

    recordAnnotation: (p: Input<typeof cp.annotations.createAnnotation>) => call(ApiAckResponseSchema, cp.annotations.createAnnotation, p),
    resolveApproval: (p: Parameters<typeof resolveApprovalBody>[0]) =>
      call(ApiAckResponseSchema, cp.approvals.resolveApproval, { ...resolveApprovalBody(p), approvalId: p.approvalId }),
    saveAnnotationView: (factoryId: string, config: AnnotationViewConfig) =>
      call(ApiAckResponseSchema, cp.annotations.saveAnnotationView, { ...config, factoryId }),
    resetAnnotationView: (factoryId: string) => call(ApiAckResponseSchema, cp.annotations.resetAnnotationView, { factoryId }),
    listFactories,
    listApprovals,

    listSchedules: () => call(SchedulesListDataSchema, cp.schedules.listSchedules, {}),
    createSchedule: (p: Input<typeof cp.schedules.createSchedule>) => call(ApiAckResponseSchema, cp.schedules.createSchedule, p),
    updateSchedule: (p: Input<typeof cp.schedules.updateSchedule>) => call(ApiAckResponseSchema, cp.schedules.updateSchedule, p),
    triggerSchedule: (scheduleId: string) => call(ScheduleTriggerResponseSchema, cp.schedules.triggerSchedule, { scheduleId }),
    deleteSchedule: (scheduleId: string) => call(ApiAckResponseSchema, cp.schedules.deleteSchedule, { scheduleId }),

    listEvents: (filters: Omit<Input<typeof cp.events.eventLog>, "limit">) => call(EventsPageSchema, cp.events.eventLog, { ...filters, limit: "40" }),
    listSessions: (runId?: string) =>
      call(Schema.Struct({ sessions: Schema.Array(SessionRowSchema) }), cp.sessions.listSessions, { runId }).pipe(Effect.map((r) => r.sessions)),
    listAudit: (cursor?: string) => call(AuditPageSchema, cp.studio.listAudit, { cursor, limit: "30" }),

    loadBandits: (factoryId?: string) =>
      Effect.all(
        {
          bandits: call(Schema.Struct({ arms: Schema.Array(BanditArmRowSchema), gepa: GepaStateSchema }), cp.bandits.listBandits, { factoryId }),
          factories: listFactories(),
          providerPacing: call(ProviderPacingSchema, cp.quotas.listProviderQuotas, {}),
          annotations: call(Schema.Struct({ alignment: AnnotationAlignmentSchema }), cp.annotations.listAnnotations, {}),
        },
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map((r): BanditsPageData => ({
          arms: r.bandits.arms,
          gepa: r.bandits.gepa,
          factories: r.factories,
          providerPacing: r.providerPacing,
          alignment: r.annotations.alignment,
        })),
      ),
    sampleBanditArm: (p: Input<typeof cp.bandits.selectBanditArm>) => call(ApiAckResponseSchema, cp.bandits.selectBanditArm, p),
    decayBandits: (factoryId?: string) => call(ApiAckResponseSchema, cp.bandits.decayBandits, { factoryId: factoryId || undefined }),
    upsertProviderQuota: (p: Input<typeof cp.quotas.upsertProviderQuota>) => call(ApiAckResponseSchema, cp.quotas.upsertProviderQuota, p),
    createBanditArm: (p: Input<typeof cp.bandits.createBanditArm>) => call(CreateBanditArmResponseSchema, cp.bandits.createBanditArm, p),
    setBanditArmStatus: (p: Input<typeof cp.bandits.setBanditArmStatus>) => call(ApiAckResponseSchema, cp.bandits.setBanditArmStatus, p),
    triggerGepa: (factoryId: string) => call(GepaAskedSchema, cp.bandits.triggerGepa, { factoryId }),

    listProviders: () =>
      call(Schema.Struct({ providers: Schema.Array(ProviderCredentialViewSchema) }), cp.providers.listProviders, {}).pipe(
        Effect.map((r) => r.providers),
      ),
    createProvider: (p: Input<typeof cp.providers.createProvider>) => call(ProviderResponseSchema, cp.providers.createProvider, p),
    updateProvider: (providerId: string, p: Omit<Input<typeof cp.providers.updateProvider>, "providerId">) =>
      call(ProviderResponseSchema, cp.providers.updateProvider, { ...p, providerId }),
    clearProviderApiKey: (providerId: string) => call(ProviderResponseSchema, cp.providers.clearProviderApiKey, { providerId }),
    deleteCustomProvider: (providerId: string) => call(ApiAckResponseSchema, cp.providers.deleteProvider, { providerId }),
    startProviderOAuth: (providerId: string, authMethod?: string) =>
      call(ProviderOAuthFlowResponseSchema, cp.providers.startProviderOAuth, { providerId, authMethod: authMethod || undefined }),
    submitProviderOAuthCode: (providerId: string, flowId: string, code: string) =>
      call(ProviderOAuthFlowResponseSchema, cp.providers.submitProviderOAuthCode, { providerId, flowId, code }),
    cancelProviderOAuth: (providerId: string, flowId: string) =>
      call(ProviderOAuthFlowResponseSchema, cp.providers.cancelProviderOAuth, { providerId, flowId }),

    listWebhooks: () =>
      call(Schema.Struct({ triggers: Schema.Array(WebhookTriggerViewSchema) }), cp.webhooks.listWebhooks, {}).pipe(Effect.map((r) => r.triggers)),
    createWebhook: (p: Input<typeof cp.webhooks.createWebhook>) => call(WebhookCreatedSchema, cp.webhooks.createWebhook, p),
    updateWebhook: (triggerId: string, p: Omit<Input<typeof cp.webhooks.updateWebhook>, "triggerId">) =>
      call(WebhookResponseSchema, cp.webhooks.updateWebhook, { ...p, triggerId }),
    deleteWebhook: (triggerId: string) => call(ApiAckResponseSchema, cp.webhooks.deleteWebhook, { triggerId }),
    testWebhook: (triggerId: string) => call(WebhookTestResultSchema, cp.webhooks.testWebhook, { triggerId, rawBody: "{}" }),

    listBenchmarks: () =>
      call(Schema.Struct({ suites: Schema.Array(BenchmarkSuiteSummarySchema) }), cp.benchmarks.listBenchmarks, {}).pipe(Effect.map((r) => r.suites)),
    getBenchmarkDetail: (suiteId: string) => call(BenchmarkSuiteDetailViewSchema, cp.benchmarks.getBenchmark, { suiteId }),
    createBenchmarkSuite: (p: Input<typeof cp.benchmarks.createBenchmark>) => call(BenchmarkSuiteCreatedSchema, cp.benchmarks.createBenchmark, p),
    addRunToBenchmark: (suiteId: string, runId: string) => call(BenchmarkCaseAddedSchema, cp.benchmarks.addBenchmarkCase, { suiteId, runId }),
    removeBenchmarkCase: (suiteId: string, caseId: string) => call(ApiAckResponseSchema, cp.benchmarks.removeBenchmarkCase, { suiteId, caseId }),
    runBenchmarkSuite: (suiteId: string, armIds?: ReadonlyArray<string>) =>
      call(BenchmarkRunResultSchema, cp.benchmarks.replayBenchmark, { suiteId, armIds: armIds?.length ? armIds : undefined }),
    promoteBenchmarkArm: (suiteId: string, armId: string) =>
      call(BenchmarkPromoteResultSchema, cp.benchmarks.promoteBenchmarkArm, { suiteId, armId }),
  };
};

export type ControlPlaneClientShape = ReturnType<typeof makeClient>;

export class ControlPlaneClient extends Context.Service<ControlPlaneClient, ControlPlaneClientShape>()(
  "@factorify/workbench/lib/api-client/ControlPlaneClient",
) {}

export const ControlPlaneClientLive = Layer.succeed(ControlPlaneClient, makeClient());
