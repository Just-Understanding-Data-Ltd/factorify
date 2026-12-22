import { AgentProtocolSchema } from "@tx-agent-kit/application/control-plane/schemas";
import { Effect, Layer, Schema } from "effect";
import { Command } from "effect/ui";
import { WorkbenchApiError } from "@wb/domain/errors";
import {
  AnnotationViewConfigSchema,
  ApiAckResponseSchema,
  AttachmentRefSchema,
  CreateBanditArmResponseSchema,
  GepaAskedSchema,
  ResumeRunResponseSchema,
  ScheduleTriggerResponseSchema,
  WorkflowDetailViewConfigSchema,
  type AttachmentRef,
} from "@wb/domain/types";
import { ControlPlaneClient } from "@wb/lib/api-client";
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
  REFRESH_SCOPES,
  tagsForRefreshScope,
} from "./tags";
import { optBool, optNum, optStr } from "@wb/domain/field-schemas";

export class CreateScheduleCommand extends Command.Service<CreateScheduleCommand>()(
  "workbench/CreateSchedule",
  {
    args: {
      name: Schema.String,
      factoryId: Schema.String,
      queueId: optStr,
      armId: optStr,
      cronExpr: Schema.String,
      timezone: optStr,
      overlapPolicy: Schema.optional(Schema.Literals(["skip", "allow", "buffer_one", "cancel_other"])),
      batchSize: optNum,
      payloadJson: optStr,
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.createSchedule));
}

export class UpdateScheduleCommand extends Command.Service<UpdateScheduleCommand>()(
  "workbench/UpdateSchedule",
  {
    args: {
      scheduleId: Schema.String,
      status: Schema.Literals(["active", "paused"]),
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.updateSchedule));
}

export class TriggerScheduleCommand extends Command.Service<TriggerScheduleCommand>()(
  "workbench/TriggerSchedule",
  {
    args: { scheduleId: Schema.String },
    success: ScheduleTriggerResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, WorkflowsTag, QueueTag, DashboardTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => (args) => api.triggerSchedule(args.scheduleId)));
}

export class DeleteScheduleCommand extends Command.Service<DeleteScheduleCommand>()(
  "workbench/DeleteSchedule",
  {
    args: { scheduleId: Schema.String },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => (args) => api.deleteSchedule(args.scheduleId)));
}

export class RefreshTagsCommand extends Command.Service<RefreshTagsCommand>()("workbench/RefreshTags", {
  args: { scope: Schema.Literals(REFRESH_SCOPES) },
  success: Schema.Struct({ ok: Schema.Boolean }),
  error: Schema.Never,
  invalidates: (args) => tagsForRefreshScope(args.scope),
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed({ ok: true })));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ runId, files }) =>
    Effect.gen(function* () {
      const uploaded: Array<AttachmentRef> = [];
      for (const f of files) {
        const res = yield* api.uploadAttachment(runId, f);
        uploaded.push(res.attachment);
      }
      return uploaded;
    })));
}

export class CreateQueueCommand extends Command.Service<CreateQueueCommand>()("workbench/CreateQueue", {
  args: {
    id: Schema.String,
    kind: Schema.Literals(["intake", "resource"]),
    maxConcurrency: Schema.Number,
    priorityPolicy: Schema.Literals(["fifo", "priority", "deadline"]),
  },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, QueueTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.createQueue));
}

export class QueueActionCommand extends Command.Service<QueueActionCommand>()("workbench/QueueAction", {
  args: {
    queueId: Schema.String,
    action: Schema.Literals(["pause", "resume", "drain"]),
  },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, QueueTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ queueId, action }) => api.queueAction(queueId, action)));
}

export class PushCsvCommand extends Command.Service<PushCsvCommand>()("workbench/PushCsv", {
  args: {
    queueId: Schema.String,
    factoryId: Schema.String,
    csvText: Schema.String,
  },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, WorkflowsTag, QueueTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ queueId, factoryId, csvText }) => api.pushCsv(queueId, factoryId, csvText)));
}

export class DrainWorkerCommand extends Command.Service<DrainWorkerCommand>()("workbench/DrainWorker", {
  args: { workerId: Schema.String },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ workerId }) => api.drainWorker(workerId)));
}

export class AckAlertCommand extends Command.Service<AckAlertCommand>()("workbench/AckAlert", {
  args: { alertId: Schema.String },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ alertId }) => api.ackAlert(alertId)));
}

export class BackupDbCommand extends Command.Service<BackupDbCommand>()("workbench/BackupDb", {
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, AuditTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => () => api.backupDb()));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => (args) => api.saveWorkflowView(args.factoryId, args.config)));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => (args) => api.resetWorkflowView(args.factoryId)));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.resumeRun));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.sendWorkflowSignal));
}

export class CompactSessionCommand extends Command.Service<CompactSessionCommand>()(
  "workbench/CompactSession",
  {
    args: {
      runId: Schema.String,
      sessionId: optStr,
      stageId: optStr,
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [RunDetailTag, SessionsTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.compactSession));
}

export class SubmitVerdictCommand extends Command.Service<SubmitVerdictCommand>()(
  "workbench/SubmitVerdict",
  {
    args: {
      runId: Schema.String,
      factoryId: Schema.String,
      approvalId: optStr,
      decision: Schema.Literals(["approve", "reject", "rewind"]),
      verdict: Schema.Literals(["good", "bad", "needs-edit"]),
      reviewer: Schema.String,
      note: optStr,
      tags: Schema.Array(Schema.String),
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [AnnotateTag, QueueTag, WorkflowsTag, DashboardTag, RunDetailTag],
  },
) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => (args) =>
    args.approvalId
      ? api.resolveApproval({
          approvalId: args.approvalId,
          decision: args.decision,
          reviewer: args.reviewer,
          note: args.note,
          tags: args.tags,
        })
      : api.recordAnnotation({
          runId: args.runId,
          factoryId: args.factoryId,
          // Without a gate to rewind, "needs edit" is recorded as the verdict it stands for.
          verdict: args.verdict === "needs-edit" ? "rewind" : args.verdict,
          reviewer: args.reviewer,
          note: args.note,
          tags: args.tags,
        })));
}

export class SaveAnnotationViewCommand extends Command.Service<SaveAnnotationViewCommand>()(
  "workbench/SaveAnnotationView",
  {
    args: {
      factoryId: Schema.String,
      config: AnnotationViewConfigSchema,
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [AnnotateTag, RunDetailTag],
  },
) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ factoryId, config }) => api.saveAnnotationView(factoryId, config)));
}

export class ResetAnnotationViewCommand extends Command.Service<ResetAnnotationViewCommand>()(
  "workbench/ResetAnnotationView",
  {
    args: { factoryId: Schema.String },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [AnnotateTag, RunDetailTag],
  },
) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ factoryId }) => api.resetAnnotationView(factoryId)));
}

export class SampleBanditCommand extends Command.Service<SampleBanditCommand>()("workbench/SampleBandit", {
  args: { factoryId: Schema.String, pacingEnabled: optBool },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.sampleBanditArm));
}

export class DecayBanditsCommand extends Command.Service<DecayBanditsCommand>()("workbench/DecayBandits", {
  args: { factoryId: optStr },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ factoryId }) => api.decayBandits(factoryId)));
}

export class UpsertProviderQuotaCommand extends Command.Service<UpsertProviderQuotaCommand>()(
  "workbench/UpsertProviderQuota",
  {
    args: {
      providerId: Schema.String,
      weeklyRemainingPct: Schema.Number,
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [BanditsTag],
  },
) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.upsertProviderQuota));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.createBanditArm));
}

export class TriggerGepaCommand extends Command.Service<TriggerGepaCommand>()("workbench/TriggerGepa", {
  args: { factoryId: Schema.String },
  success: GepaAskedSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ factoryId }) => api.triggerGepa(factoryId)));
}

export class SetBanditArmStatusCommand extends Command.Service<SetBanditArmStatusCommand>()("workbench/SetBanditArmStatus", {
  args: { armId: Schema.String, status: Schema.Literals(["active", "retired"]) },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.setBanditArmStatus));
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
  CompactSessionCommand.layer,
  SubmitVerdictCommand.layer,
  SaveAnnotationViewCommand.layer,
  ResetAnnotationViewCommand.layer,
  SampleBanditCommand.layer,
  DecayBanditsCommand.layer,
  UpsertProviderQuotaCommand.layer,
  CreateBanditArmCommand.layer,
  TriggerGepaCommand.layer,
  SetBanditArmStatusCommand.layer,
);
