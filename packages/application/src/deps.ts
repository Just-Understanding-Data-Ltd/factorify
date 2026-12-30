import { pacingOf } from "@factorify/config";
import { makeServiceAccounts } from "@domains/auth";
import { makeAgentSessions, makeAgentTranscripts, makeProviderCredentials } from "@domains/agents";
import { makeAnnotations, makeReviewSettings } from "@domains/annotations";
import { makeAlerts, makeAuditLog, makeOutboundWebhooks } from "@domains/audit";
import { makeArms } from "@domains/bandit-arms";
import { makeBenchmarks, makeFactoryDefinitions, makeWebhookTriggers, makeWorkflowSchedules, makeWorkflowViews } from "@domains/factories";
import {
  makeDurableWorkflow,
  makeRunArtifacts,
  makeRunComparisons,
  makeRunEnrichments,
  makeRunHierarchy,
  makeRunList,
  makeRunComponents,
  makeRunThroughput,
  makeRunMetrics,
  makeRunReviews,
  makeRunSpans,
  type R2S3Config,
} from "@domains/factory-runs";
import { makeWorkerRegistry } from "@domains/hosts";
import { makeRubrics } from "@domains/rubrics";
import { makeSpendLedger } from "@domains/spend";
import { type EventBus, makeResendNotifier } from "./platform/adapters";
import { makeBackupRunner } from "./workflows/backup";
import type { SecretsCipher } from "@factorify/runtime";
import type { ConfigStore } from "./platform/config-store";
import { makeDispatch } from "./workflows/dispatch";
import type { SqliteDb } from "./platform/db/sqlite";
import { makeInstrumentation } from "./platform/instrumentation";
import { makeQueueAndonService } from "./workflows/queues-andon";
import { makeRunWorkflow } from "./workflows/run-workflow";
import { makeRuntimeMetricsTracker } from "./platform/runtime-metrics";
import { makeWebhookSender, type NameLookup } from "./platform/webhook-sender";
import type { ControlPlaneBuild, ControlPlaneDeps } from "./platform/use-case";

/** What the host supplies: open resources and configuration. Everything else is built from them. */
interface ControlPlaneResources {
  /** A migrated control-plane database. */
  readonly db: SqliteDb;
  /** Its file path (`:memory:` for none), whose size runtime metrics report. */
  readonly dbPath: string;
  readonly configStore: ConfigStore;
  readonly secretsCipher: SecretsCipher;
  /** Live updates go out on it to the SSE stream. */
  readonly bus: EventBus;
  /** Where run artifacts and uploads live on this machine. */
  readonly artifactsRoot: string;
  /** Alert emails are sent through Resend only when a key is set. */
  readonly resendApiKey?: string;
  /** Artifacts, uploads and database backups go to R2 when set. */
  readonly r2Config?: R2S3Config;
  /** Where backups are kept when R2 is not configured. */
  readonly localBackupsDir?: string;
  /** Whether an outbound webhook may be sent to this machine or a private network: for a receiver beside the control plane, and for tests. */
  readonly webhookPrivateAddresses?: boolean;
  /** How the name of a webhook's receiver is asked for, in place of the name servers: for tests, which ask nobody. */
  readonly webhookNameLookup?: NameLookup;
  readonly build: ControlPlaneBuild;
}

/** Every service the control plane's use cases and adapters run on, built over one database. */
export const makeControlPlaneDeps = (resources: ControlPlaneResources): ControlPlaneDeps => {
  const { db, configStore, secretsCipher, bus, r2Config } = resources;
  const dispatch = makeDispatch(db);
  const auditLog = makeAuditLog(db.orm);
  const instrumentation = makeInstrumentation(db, bus);
  const pacingSettings = () => pacingOf(configStore.getConfig());
  const notifier = makeResendNotifier(resources.resendApiKey);
  const queueAndon = makeQueueAndonService({
    db,
    instrumentation,
    bus,
    notifier,
    getConfig: configStore.getConfig,
  });
  const runSpans = makeRunSpans(db.orm);
  const allowPrivate = resources.webhookPrivateAddresses === true;
  return {
    notifier,
    db,
    configStore,
    dispatch,
    arms: makeArms(db.orm),
    factoryDefinitions: makeFactoryDefinitions(db.orm),
    rubrics: makeRubrics(db.orm),
    spendLedger: makeSpendLedger(db.orm),
    auditLog,
    runList: makeRunList(db.orm),
    runComponents: makeRunComponents(db.orm),
    runThroughput: makeRunThroughput(db.orm),
    runEnrichments: makeRunEnrichments(db.orm),
    instrumentation,
    workflow: makeDurableWorkflow(db.orm),
    queueAndon,
    runWorkflow: makeRunWorkflow({
      db,
      instrumentation,
      bus,
      queueAndon,
      runSpans,
      getConfig: configStore.getConfig,
      artifactsRoot: resources.artifactsRoot,
      r2Config,
    }),
    schedules: makeWorkflowSchedules(db.orm, pacingSettings),
    webhooks: makeWebhookTriggers(db.orm, secretsCipher, pacingSettings),
    outboundWebhooks: makeOutboundWebhooks(db.orm, secretsCipher, { allowPrivate }),
    webhookSender: makeWebhookSender({ allowPrivate, ...(resources.webhookNameLookup ? { lookupName: resources.webhookNameLookup } : {}) }),
    providerCredentials: makeProviderCredentials(db.orm, secretsCipher),
    runtimeMetrics: makeRuntimeMetricsTracker(resources.dbPath, () => bus.subscriberCount()),
    bus,
    backup: makeBackupRunner({
      db,
      auditLog,
      instrumentation,
      ...(r2Config ? { r2: { config: r2Config, keepLatest: () => configStore.getConfig().backups.keepLatest } } : {}),
      ...(resources.localBackupsDir === undefined ? {} : { localBackupsDir: resources.localBackupsDir }),
    }),
    artifactsRoot: resources.artifactsRoot,
    ...(r2Config ? { r2Config } : {}),
    benchmarks: makeBenchmarks(db.orm),
    runHierarchy: makeRunHierarchy(db.orm),
    agentTranscripts: makeAgentTranscripts(db.orm),
    serviceAccounts: makeServiceAccounts(db.orm),
    agentSessions: makeAgentSessions(db.orm),
    runMetrics: makeRunMetrics(db.orm),
    annotations: makeAnnotations(db.orm),
    reviewSettings: makeReviewSettings(db.orm),
    runReviews: makeRunReviews(db.orm),
    runComparisons: makeRunComparisons(db.orm),
    workflowViews: makeWorkflowViews(db.orm),
    workerRegistry: makeWorkerRegistry(db.orm),
    alerts: makeAlerts(db.orm),
    runArtifacts: makeRunArtifacts(db.orm),
    runSpans,
    build: resources.build,
  };
};
