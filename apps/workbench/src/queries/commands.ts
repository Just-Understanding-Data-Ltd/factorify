import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { AgentProtocolSchema } from "@factorify/application/control-plane/schemas";
import { PreferenceSchema, RemarksSchema, ReviewSettingsSchema, ReviewVerdictSchema } from "@factorify/sdk/protocol";
import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/ui";
import { WorkbenchApiError } from "@wb/domain/errors";
import {
  ApiAckResponseSchema,
  AttachmentRefSchema,
  CreateBanditArmResponseSchema,
  GepaAskedSchema,
  ResumeRunResponseSchema,
  WorkflowDetailViewConfigSchema,
} from "@wb/domain/types";
import * as api from "@wb/lib/api-client";
import {
  AnnotateTag,
  AuditTag,
  BanditsTag,
  DashboardTag,
  EventsTag,
  FactoriesTag,
  QueueTag,
  RunDetailTag,
  SchedulesTag,
  SessionsTag,
  WorkflowsTag,
  RefreshScope,
  tagsForRefreshScope,
} from "./tags";
import { optBool, optNum, optStr } from "@wb/domain/field-schemas";

export class CreateScheduleCommand extends Command.Service<CreateScheduleCommand>()(
  "workbench/CreateSchedule",
  {
    args: cp.schedules.createSchedule.input.fields,
    success: cp.schedules.createSchedule.output,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer((schedule) => api.ask(cp.schedules.createSchedule, schedule));
}

export class UpdateScheduleCommand extends Command.Service<UpdateScheduleCommand>()(
  "workbench/UpdateSchedule",
  {
    args: cp.schedules.updateSchedule.input.fields,
    success: cp.schedules.updateSchedule.output,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer((changes) => api.ask(cp.schedules.updateSchedule, changes));
}

export class TriggerScheduleCommand extends Command.Service<TriggerScheduleCommand>()(
  "workbench/TriggerSchedule",
  {
    args: cp.schedules.triggerSchedule.input.fields,
    success: cp.schedules.triggerSchedule.output,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, WorkflowsTag, QueueTag, DashboardTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer((schedule) => api.ask(cp.schedules.triggerSchedule, schedule));
}

export class DeleteScheduleCommand extends Command.Service<DeleteScheduleCommand>()(
  "workbench/DeleteSchedule",
  {
    args: cp.schedules.deleteSchedule.input.fields,
    success: cp.schedules.deleteSchedule.output,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer((schedule) => api.ask(cp.schedules.deleteSchedule, schedule));
}

export class RefreshTagsCommand extends Command.Service<RefreshTagsCommand>()("workbench/RefreshTags", {
  args: { scope: RefreshScope },
  success: Schema.Struct({ ok: Schema.Boolean }),
  error: Schema.Never,
  invalidates: (args) => tagsForRefreshScope(args.scope),
}) {
  static readonly layer = this.toLayer(() => Effect.succeed({ ok: true }));
}

export class UploadAttachmentsCommand extends Command.Service<UploadAttachmentsCommand>()(
  "workbench/UploadAttachments",
  {
    args: {
      runId: Schema.String,
      files: Schema.Array(Schema.instanceOf(File)),
    },
    success: Schema.Array(AttachmentRefSchema),
    error: WorkbenchApiError,
  },
) {
  static readonly layer = this.toLayer(({ runId, files }) => Effect.forEach(files, (file) => api.uploadAttachment(runId, file)));
}

export class CreateQueueCommand extends Command.Service<CreateQueueCommand>()("workbench/CreateQueue", {
  args: cp.queues.createQueue.input.fields,
  success: cp.queues.createQueue.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, QueueTag],
}) {
  static readonly layer = this.toLayer((queue) => api.ask(cp.queues.createQueue, queue));
}

const QUEUE_ACTIONS = { pause: cp.queues.pauseQueue, resume: cp.queues.resumeQueue, drain: cp.queues.drainQueue } as const;

export class QueueActionCommand extends Command.Service<QueueActionCommand>()("workbench/QueueAction", {
  args: {
    queueId: Schema.String,
    action: Schema.Literals(["pause", "resume", "drain"]),
  },
  success: cp.queues.pauseQueue.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, QueueTag],
}) {
  static readonly layer = this.toLayer(({ queueId, action }) => api.ask(QUEUE_ACTIONS[action], { queueId }));
}

export class PushCsvCommand extends Command.Service<PushCsvCommand>()("workbench/PushCsv", {
  args: cp.queues.pushCsvToQueue.input.fields,
  success: cp.queues.pushCsvToQueue.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, WorkflowsTag, QueueTag],
}) {
  static readonly layer = this.toLayer((rows) => api.ask(cp.queues.pushCsvToQueue, rows, { headers: { "Content-Type": "text/csv" } }));
}

export class DrainWorkerCommand extends Command.Service<DrainWorkerCommand>()("workbench/DrainWorker", {
  args: cp.workers.drainWorker.input.fields,
  success: cp.workers.drainWorker.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag],
}) {
  static readonly layer = this.toLayer((worker) => api.ask(cp.workers.drainWorker, worker));
}

export class AckAlertCommand extends Command.Service<AckAlertCommand>()("workbench/AckAlert", {
  args: cp.studio.acknowledgeAlert.input.fields,
  success: cp.studio.acknowledgeAlert.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag],
}) {
  static readonly layer = this.toLayer((alert) => api.ask(cp.studio.acknowledgeAlert, alert));
}

export class BackupDbCommand extends Command.Service<BackupDbCommand>()("workbench/BackupDb", {
  success: cp.admin.backupDatabase.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, AuditTag],
}) {
  static readonly layer = this.toLayer(() => api.ask(cp.admin.backupDatabase, {}));
}

export class SaveWorkflowViewCommand extends Command.Service<SaveWorkflowViewCommand>()(
  "workbench/SaveWorkflowView",
  {
    args: {
      factoryId: Schema.String,
      config: WorkflowDetailViewConfigSchema,
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [RunDetailTag, FactoriesTag],
  },
) {
  static readonly layer = this.toLayer((args) => api.saveWorkflowView(args.factoryId, args.config));
}

export class ResetWorkflowViewCommand extends Command.Service<ResetWorkflowViewCommand>()(
  "workbench/ResetWorkflowView",
  {
    args: { factoryId: Schema.String },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [RunDetailTag, FactoriesTag],
  },
) {
  static readonly layer = this.toLayer((args) => api.resetWorkflowView(args.factoryId));
}

export class ResumeRunCommand extends Command.Service<ResumeRunCommand>()("workbench/ResumeRun", {
  args: {
    runId: Schema.String,
    fromStage: optStr,
    invalidateDownstream: optBool,
    note: optStr,
    mode: Schema.optional(Schema.Literals(["resume", "fork"])),
    prompt: optStr,
    attachmentIds: Schema.optional(Schema.Array(Schema.String)),
    sessionId: optStr,
    forkFromTurn: optNum,
    protocol: Schema.optional(AgentProtocolSchema),
  },
  success: ResumeRunResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [RunDetailTag, WorkflowsTag, SessionsTag, QueueTag, EventsTag],
}) {
  static readonly layer = this.toLayer(api.resumeRun);
}

export class SendWorkflowSignalCommand extends Command.Service<SendWorkflowSignalCommand>()(
  "workbench/SendWorkflowSignal",
  {
    args: {
      runId: Schema.String,
      signalName: Schema.String,
      payloadJson: optStr,
      note: optStr,
      wakeRun: Schema.optional(Schema.Boolean),
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [RunDetailTag, DashboardTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer(api.sendWorkflowSignal);
}

/** Says what a reviewer thinks of a run. */
export class SubmitReviewCommand extends Command.Service<SubmitReviewCommand>()("workbench/SubmitReview", {
  args: {
    runId: Schema.String,
    factoryId: Schema.String,
    /** The review it answers; null outside one. */
    approvalId: Schema.NullOr(Schema.String),
    verdict: ReviewVerdictSchema,
    /** The step to send the run back to. */
    to: optStr,
    ...RemarksSchema.fields,
  },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [AnnotateTag, QueueTag, WorkflowsTag, DashboardTag, RunDetailTag],
}) {
  static readonly layer = this.toLayer(api.submitReview);
}

/** Puts two results side by side for the reviewer. */
export class OpenComparisonCommand extends Command.Service<OpenComparisonCommand>()("workbench/OpenComparison", {
  args: cp.comparisons.openComparison.input.fields,
  success: cp.comparisons.openComparison.output,
  error: WorkbenchApiError,
}) {
  static readonly layer = this.toLayer((runs) => api.ask(cp.comparisons.openComparison, runs));
}

/** Says which of two results is better, and what the reviewer thinks of each. */
export class AnswerComparisonCommand extends Command.Service<AnswerComparisonCommand>()("workbench/AnswerComparison", {
  args: { comparisonId: Schema.String, better: PreferenceSchema, a: Schema.optional(RemarksSchema), b: Schema.optional(RemarksSchema) },
  success: cp.comparisons.answerComparison.output,
  error: WorkbenchApiError,
  invalidates: () => [AnnotateTag, RunDetailTag],
}) {
  static readonly layer = this.toLayer(api.answerComparison);
}

/** Decides what becomes of the runs that were compared, one after the other. */
export class DecideComparedCommand extends Command.Service<DecideComparedCommand>()("workbench/DecideCompared", {
  args: {
    decisions: Schema.Array(Schema.Struct({ runId: Schema.String, factoryId: Schema.String, approvalId: Schema.NullOr(Schema.String), verdict: Schema.Literals(["good", "bad"]) })),
  },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [AnnotateTag, QueueTag, WorkflowsTag, DashboardTag, RunDetailTag],
}) {
  static readonly layer = this.toLayer(({ decisions }) => Effect.as(Effect.forEach(decisions, api.submitReview, { discard: true }), { ok: true }));
}

export class SaveReviewSettingsCommand extends Command.Service<SaveReviewSettingsCommand>()("workbench/SaveReviewSettings", {
  args: { factoryId: Schema.String, settings: ReviewSettingsSchema },
  success: cp.factories.saveReviewSettings.output,
  error: WorkbenchApiError,
  invalidates: () => [AnnotateTag],
}) {
  static readonly layer = this.toLayer(({ factoryId, settings }) => api.ask(cp.factories.saveReviewSettings, { ...settings, factoryId }));
}

export class ResetReviewSettingsCommand extends Command.Service<ResetReviewSettingsCommand>()("workbench/ResetReviewSettings", {
  args: cp.factories.resetReviewSettings.input.fields,
  success: cp.factories.resetReviewSettings.output,
  error: WorkbenchApiError,
  invalidates: () => [AnnotateTag],
}) {
  static readonly layer = this.toLayer((factory) => api.ask(cp.factories.resetReviewSettings, factory));
}

export class SampleBanditCommand extends Command.Service<SampleBanditCommand>()("workbench/SampleBandit", {
  args: { factoryId: Schema.String },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer(api.sampleBanditArm);
}

export class DecayBanditsCommand extends Command.Service<DecayBanditsCommand>()("workbench/DecayBandits", {
  args: { factoryId: optStr },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag],
}) {
  static readonly layer = this.toLayer(({ factoryId }) => api.decayBandits(factoryId));
}

export class CreateBanditArmCommand extends Command.Service<CreateBanditArmCommand>()(
  "workbench/CreateBanditArm",
  {
    args: {
      factoryId: Schema.String,
      slug: Schema.String,
      role: Schema.optional(Schema.Literals(["baseline", "gepa", "mipro", "explore", "custom"])),
      status: Schema.optional(Schema.Literals(["active", "candidate"])),
      /** The arm it was made from. */
      parentArmId: Schema.optional(Schema.String),
      configJson: Schema.String,
    },
    success: CreateBanditArmResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [BanditsTag, FactoriesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer(api.createBanditArm);
}

export class TriggerGepaCommand extends Command.Service<TriggerGepaCommand>()("workbench/TriggerGepa", {
  args: { factoryId: Schema.String },
  success: GepaAskedSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer(({ factoryId }) => api.triggerGepa(factoryId));
}

export class SetBanditArmStatusCommand extends Command.Service<SetBanditArmStatusCommand>()("workbench/SetBanditArmStatus", {
  args: { armId: Schema.String, status: Schema.Literals(["active", "retired"]) },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer(api.setBanditArmStatus);
}

export const CommandsLayer = Layer.mergeAll(
  CreateScheduleCommand.layer,
  UpdateScheduleCommand.layer,
  TriggerScheduleCommand.layer,
  DeleteScheduleCommand.layer,
  RefreshTagsCommand.layer,
  UploadAttachmentsCommand.layer,
  CreateQueueCommand.layer,
  QueueActionCommand.layer,
  PushCsvCommand.layer,
  DrainWorkerCommand.layer,
  AckAlertCommand.layer,
  BackupDbCommand.layer,
  SaveWorkflowViewCommand.layer,
  ResetWorkflowViewCommand.layer,
  ResumeRunCommand.layer,
  SendWorkflowSignalCommand.layer,
  SubmitReviewCommand.layer,
  OpenComparisonCommand.layer,
  AnswerComparisonCommand.layer,
  DecideComparedCommand.layer,
  SaveReviewSettingsCommand.layer,
  ResetReviewSettingsCommand.layer,
  SampleBanditCommand.layer,
  DecayBanditsCommand.layer,
  CreateBanditArmCommand.layer,
  TriggerGepaCommand.layer,
  SetBanditArmStatusCommand.layer,
);
