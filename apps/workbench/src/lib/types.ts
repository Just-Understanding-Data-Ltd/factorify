import { type AnswerOf, controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Schema, Struct } from "effect";
import { WorkflowRefSchema } from "@factorify/sdk/protocol";
import { NullableString } from "./field-schemas";

/**
 * The control plane's answers, as the contracts of its operations declare them, and what a page puts together from
 * several of them.
 */
export type QueueRow = AnswerOf<typeof cp.queues.listQueues>["queues"][number];

export type WorkerRow = AnswerOf<typeof cp.workers.listWorkers>["workers"][number];

export type FactoryRow = AnswerOf<typeof cp.factories.listFactories>["factories"][number];

type RunHierarchy = AnswerOf<typeof cp.runs.getRunHierarchy>;
export type ChildWorkflowNode = RunHierarchy["childrenTree"][number];
export type RunActivityRow = RunHierarchy["activities"][number];
export type AgentStreamItemRow = RunHierarchy["streamItems"][number];
export type WorkflowSignalRow = RunHierarchy["signals"][number];
export type AgentMessageRow = RunHierarchy["agentThread"][number];
export type SessionRow = RunHierarchy["sessions"][number];
/** A session in the list of all, with the run it is of and how far it has come. */
export type ListedSessionRow = AnswerOf<typeof cp.sessions.listSessions>["sessions"][number];
export type ApprovalRow = RunHierarchy["pendingApprovals"][number];
export type FactoryEventRow = RunHierarchy["events"][number];
export type RunsPageData = AnswerOf<typeof cp.runTelemetry.listRuns>;
/** A run as it is listed. */
export type RunRow = RunsPageData["runs"][number];
/** A workspace that runs belong to, with how many there are of them and how many wait. */
export type WorkspaceRow = AnswerOf<typeof cp.runTelemetry.listWorkspaces>["workspaces"][number];

export type BanditsPageData = AnswerOf<typeof cp.bandits.listBandits>;
export type BanditArmRow = BanditsPageData["arms"][number];
/** Whether GEPA is on, how to switch it on when it is not, and the factories that opted in. */
export type GepaState = BanditsPageData["gepa"];
/** Whether pacing is on, and what it does to the arms of each agent whose limits are known. */
export type PacingState = AnswerOf<typeof cp.bandits.getPacing>;

/** What came of the runs in a range of days, and in the days that it is compared with. */
export type OutcomesData = AnswerOf<typeof cp.studio.getOutcomes>;

export const DashboardSnapshotDataSchema = Schema.Struct({
  queues: cp.queues.listQueues.output.fields.queues,
  workers: cp.workers.listWorkers.output.fields.workers,
  factories: cp.factories.listFactories.output.fields.factories,
  recentRuns: cp.runTelemetry.listRuns.output.fields.runs,
  analytics: cp.studio.getAnalytics.output,
  config: cp.studio.getConfig.output.fields.config.mapFields(Struct.pick(["alerts", "spend"])),
  configWarnings: cp.studio.getConfig.output.fields.warnings,
  /** The version of the control plane; null when it is too old to say. */
  version: NullableString,
  spendTodayMillicents: Schema.Number,
});
export type DashboardSnapshotData = typeof DashboardSnapshotDataSchema.Type;

/** What only a run of a typed workflow has: its journal's entries and, while it is queued, what keeps it from starting. */
const WorkflowRunSchema = Schema.Struct({
  workflow: WorkflowRefSchema,
  entries: cp.runs.listRunEntries.output.fields.entries,
  findings: cp.runs.diagnoseRun.output.fields.findings,
});
export type WorkflowRun = typeof WorkflowRunSchema.Type;

const LatestWorkflowRunSchema = Schema.Struct({
  run: cp.runTelemetry.listRuns.output.fields.runs.value,
  entries: cp.runs.listRunEntries.output.fields.entries,
});
export type LatestWorkflowRun = typeof LatestWorkflowRunSchema.Type;
export const FactoryShapeSchema = Schema.Struct({ latest: Schema.NullOr(LatestWorkflowRunSchema) });

/** Everything the page of a run shows but what its agents said and did: that is empty here, and an `AgentConversation` has it. */
export const WorkflowHierarchyDataSchema = Schema.Struct({
  ...cp.runs.getRunHierarchy.output.fields,
  /** Absent for a run from before workflows were code. */
  workflowRun: Schema.optionalKey(WorkflowRunSchema),
});
export type WorkflowHierarchyData = typeof WorkflowHierarchyDataSchema.Type;

/** What was said in a conversation with an agent, and what the agent did. */
export const AgentConversationSchema = Schema.Struct({
  messages: cp.runTranscripts.listRunMessages.output.fields.messages,
  items: cp.runTranscripts.listRunStreamItems.output.fields.items,
});
export type AgentConversation = typeof AgentConversationSchema.Type;

export type NotificationRow = AnswerOf<typeof cp.studio.listAlerts>["alerts"][number];

/** How the supervisor of a factory stands. */
export type Supervision = AnswerOf<typeof cp.supervisors.getSupervisor>;

export type AuditRow = AnswerOf<typeof cp.studio.listAudit>["items"][number];

export type WorkflowScheduleRow = AnswerOf<typeof cp.schedules.listSchedules>["schedules"][number];

export type ProviderCredentialView = AnswerOf<typeof cp.providers.listProviders>["providers"][number];

export type WebhookTriggerView = AnswerOf<typeof cp.webhooks.listWebhooks>["triggers"][number];
export type WebhookCall = AnswerOf<typeof cp.webhooks.listWebhookDeliveries>["deliveries"][number];

/** What a workspace may spend and run at once. */
export type WorkspaceBudget = AnswerOf<typeof cp.workspaceBudgets.listWorkspaceBudgets>["budgets"][number];
/** What a workspace has spent in the month under way, and how many of its runs go on. */
export type WorkspaceUsage = AnswerOf<typeof cp.workspaceBudgets.getWorkspaceUsage>;

/** An address that is told of what runs did. */
export type OutboundWebhookView = AnswerOf<typeof cp.outboundWebhooks.listOutboundWebhooks>["webhooks"][number];
/** Something that such an address was sent, or is to be sent. */
export type OutboundDelivery = AnswerOf<typeof cp.outboundWebhooks.listOutboundWebhookDeliveries>["deliveries"][number];
