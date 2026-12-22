import { AgentProtocolSchema } from "@tx-agent-kit/application/control-plane/schemas";
import {
  Effect,
  Schema,
} from "effect";
import {
  Command,
} from "effect/ui";
import {
  WorkbenchApiError,
} from "@wb/domain/errors";
import {
  AnnotationViewConfigSchema,
  ApiAckResponseSchema,
  AttachmentRefSchema,
  CreateBanditArmResponseSchema,
  ResumeRunResponseSchema,
  ScheduleTriggerResponseSchema,
  WorkflowDetailViewConfigSchema,
  type AttachmentRef,
} from "@wb/domain/types";
import {
  ControlPlaneClient,
} from "@wb/lib/api-client";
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

const optStr = Schema.optional(Schema.String);
const optBool = Schema.optional(Schema.Boolean);
const optNum = Schema.optional(Schema.Number);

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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.createSchedule({
          name: args.name,
          factoryId: args.factoryId,
          cronExpr: args.cronExpr,
          ...(args.queueId ? { queueId: args.queueId } : {}),
          ...(args.armId ? { armId: args.armId } : {}),
          ...(args.timezone ? { timezone: args.timezone } : {}),
          ...(args.overlapPolicy ? { overlapPolicy: args.overlapPolicy } : {}),
          ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
          ...(args.payloadJson ? { payloadJson: args.payloadJson } : {}),
        });
    }),
  );
}


export class UpdateScheduleCommand extends Command.Service<UpdateScheduleCommand>()(
  "workbench/UpdateSchedule",
  {
    args: {
      scheduleId: Schema.String,
      status: Schema.optional(Schema.Literals(["active", "paused"])),
      cronExpr: optStr,
      timezone: optStr,
      overlapPolicy: Schema.optional(Schema.Literals(["skip", "allow", "buffer_one", "cancel_other"])),
      batchSize: optNum,
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.updateSchedule({
          scheduleId: args.scheduleId,
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.cronExpr !== undefined ? { cronExpr: args.cronExpr } : {}),
          ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
          ...(args.overlapPolicy !== undefined ? { overlapPolicy: args.overlapPolicy } : {}),
          ...(args.batchSize !== undefined ? { batchSize: args.batchSize } : {}),
        });
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) => api.triggerSchedule(args.scheduleId);
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) => api.deleteSchedule(args.scheduleId);
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ runId, files }) =>
        Effect.gen(function* () {
          const uploaded: Array<AttachmentRef> = [];
          for (const f of files) {
            const res = yield* api.uploadAttachment(runId, f);
            uploaded.push(res.attachment);
          }
          return uploaded;
        });
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) => api.createQueue(args);
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ queueId, action }) => api.queueAction(queueId, action);
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ queueId, factoryId, csvText }) => api.pushCsv(queueId, factoryId, csvText);
    }),
  );
}


export class DrainWorkerCommand extends Command.Service<DrainWorkerCommand>()("workbench/DrainWorker", {
  args: { workerId: Schema.String },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ workerId }) => api.drainWorker(workerId);
    }),
  );
}


export class AckAlertCommand extends Command.Service<AckAlertCommand>()("workbench/AckAlert", {
  args: { alertId: Schema.String },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ alertId }) => api.ackAlert(alertId);
    }),
  );
}


export class BackupDbCommand extends Command.Service<BackupDbCommand>()("workbench/BackupDb", {
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, AuditTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return () => api.backupDb();
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) => api.saveWorkflowView(args.factoryId, args.config);
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) => api.resetWorkflowView(args.factoryId);
    }),
  );
}


export class ResumeRunCommand extends Command.Service<ResumeRunCommand>()("workbench/ResumeRun", {
  args: {
    runId: Schema.String,
    fromStage: Schema.String,
    invalidateDownstream: optBool,
    note: optStr,
    nodeInputsJson: optStr,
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.resumeRun({
          runId: args.runId,
          fromStage: args.fromStage,
          ...(args.invalidateDownstream !== undefined ? { invalidateDownstream: args.invalidateDownstream } : {}),
          ...(args.note ? { note: args.note } : {}),
          ...(args.nodeInputsJson ? { nodeInputsJson: args.nodeInputsJson } : {}),
          ...(args.mode ? { mode: args.mode } : {}),
          ...(args.prompt ? { prompt: args.prompt } : {}),
          ...(args.attachmentIds ? { attachmentIds: args.attachmentIds } : {}),
          ...(args.sessionId ? { sessionId: args.sessionId } : {}),
          ...(args.forkFromTurn !== undefined ? { forkFromTurn: args.forkFromTurn } : {}),
          ...(args.protocol ? { protocol: args.protocol } : {}),
        });
    }),
  );
}


export class SendWorkflowSignalCommand extends Command.Service<SendWorkflowSignalCommand>()(
  "workbench/SendWorkflowSignal",
  {
    args: {
      runId: Schema.String,
      signalName: Schema.String,
      payloadJson: optStr,
      sender: optStr,
      note: optStr,
      stageId: optStr,
      wakeRun: Schema.optional(Schema.Boolean),
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [RunDetailTag, DashboardTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.sendWorkflowSignal({
          runId: args.runId,
          signalName: args.signalName,
          ...(args.payloadJson !== undefined ? { payloadJson: args.payloadJson } : {}),
          ...(args.sender !== undefined ? { sender: args.sender } : {}),
          ...(args.note !== undefined ? { note: args.note } : {}),
          ...(args.stageId !== undefined ? { stageId: args.stageId } : {}),
          ...(args.wakeRun !== undefined ? { wakeRun: args.wakeRun } : {}),
        });
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.compactSession({
          runId: args.runId,
          ...(args.sessionId ? { sessionId: args.sessionId } : {}),
          ...(args.stageId ? { stageId: args.stageId } : {}),
        });
    }),
  );
}


export class SpawnChildWorkflowCommand extends Command.Service<SpawnChildWorkflowCommand>()(
  "workbench/SpawnChildWorkflow",
  {
    args: {
      parentRunId: Schema.String,
      parentStageId: Schema.String,
      factoryId: Schema.String,
      title: Schema.String,
      payloadJson: Schema.String,
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [RunDetailTag, WorkflowsTag, DashboardTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) => api.spawnChildWorkflow(args);
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        args.approvalId
          ? api.resolveApproval({
              approvalId: args.approvalId,
              decision: args.decision,
              reviewer: args.reviewer,
              ...(args.note ? { note: args.note } : {}),
              tags: args.tags,
            })
          : api.recordAnnotation({
              runId: args.runId,
              factoryId: args.factoryId,
              // Without a gate to rewind, "needs edit" is recorded as the verdict it stands for.
              verdict: args.verdict === "needs-edit" ? "rewind" : args.verdict,
              reviewer: args.reviewer,
              ...(args.note ? { note: args.note } : {}),
              tags: args.tags,
            });
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ factoryId, config }) => api.saveAnnotationView(factoryId, config);
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ factoryId }) => api.resetAnnotationView(factoryId);
    }),
  );
}


export class SampleBanditCommand extends Command.Service<SampleBanditCommand>()("workbench/SampleBandit", {
  args: { factoryId: Schema.String, pacingEnabled: optBool },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.sampleBanditArm({
          factoryId: args.factoryId,
          ...(args.pacingEnabled !== undefined ? { pacingEnabled: args.pacingEnabled } : {}),
        });
    }),
  );
}


export class DecayBanditsCommand extends Command.Service<DecayBanditsCommand>()("workbench/DecayBandits", {
  args: { factoryId: optStr },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ factoryId }) => api.decayBandits(factoryId);
    }),
  );
}


export class UpsertProviderQuotaCommand extends Command.Service<UpsertProviderQuotaCommand>()(
  "workbench/UpsertProviderQuota",
  {
    args: {
      providerId: Schema.String,
      weeklyRemainingPct: Schema.Number,
      weeklyResetAt: optStr,
      reserveFloorPct: optNum,
    },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [BanditsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.upsertProviderQuota({
          providerId: args.providerId,
          weeklyRemainingPct: args.weeklyRemainingPct,
          ...(args.weeklyResetAt !== undefined ? { weeklyResetAt: args.weeklyResetAt } : {}),
          ...(args.reserveFloorPct !== undefined ? { reserveFloorPct: args.reserveFloorPct } : {}),
        });
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.createBanditArm({
          factoryId: args.factoryId,
          slug: args.slug,
          configJson: args.configJson,
          ...(args.role !== undefined ? { role: args.role } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.parentArmId !== undefined ? { parentArmId: args.parentArmId } : {}),
        });
    }),
  );
}


export class TriggerGepaCommand extends Command.Service<TriggerGepaCommand>()("workbench/TriggerGepa", {
  args: {
    factoryId: Schema.String,
    slug: Schema.String,
    mutationSummary: Schema.String,
  },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [BanditsTag, EventsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) => api.triggerGepa(args);
    }),
  );
}
