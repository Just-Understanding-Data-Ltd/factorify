import { AttachmentRefSchema } from "@factorify/application/control-plane/schemas";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer, Schema } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { optBool, optNum, optStr } from "@wb/lib/field-schemas";
import { AnnotateTag, DashboardTag, EventsTag, FactoriesTag, QueueTag, RunDetailTag, SessionsTag, WorkflowsTag } from "@wb/lib/tags";
import { WorkflowHierarchyDataSchema } from "@wb/lib/types";

export class RunsListQuery extends Query.Service<RunsListQuery>()("workbench/RunsList", {
  args: {
    factoryId: optStr,
    status: optStr,
    bucket: optStr,
    stage: optStr,
    search: optStr,
    cursor: optStr,
    rootsOnly: optBool,
    limit: optNum,
  },
  success: cp.runTelemetry.listRuns.output,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [WorkflowsTag, QueueTag, AnnotateTag],
}) {
  static readonly layer = this.toLayer(api.listRuns);
}

export class WorkflowHierarchyQuery extends Query.Service<WorkflowHierarchyQuery>()(
  "workbench/WorkflowHierarchy",
  {
    args: { runId: Schema.String, sessionId: optStr },
    success: WorkflowHierarchyDataSchema,
    error: WorkbenchApiError,
    staleTime: "5 seconds",
    tags: [RunDetailTag],
  },
) {
  static readonly layer = this.toLayer(api.getWorkflowHierarchy);
}

export class ResumeRunCommand extends Command.Service<ResumeRunCommand>()("workbench/ResumeRun", {
  args: cp.runs.resumeRun.input.fields,
  success: cp.runs.resumeRun.output,
  error: WorkbenchApiError,
  invalidates: () => [RunDetailTag, WorkflowsTag, SessionsTag, QueueTag, EventsTag],
}) {
  static readonly layer = this.toLayer((resume) => api.ask(cp.runs.resumeRun, resume));
}

export class SendWorkflowSignalCommand extends Command.Service<SendWorkflowSignalCommand>()(
  "workbench/SendWorkflowSignal",
  {
    args: cp.workflowSignals.sendRunSignal.input.fields,
    success: cp.workflowSignals.sendRunSignal.output,
    error: WorkbenchApiError,
    invalidates: () => [RunDetailTag, DashboardTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer((signal) => api.ask(cp.workflowSignals.sendRunSignal, signal));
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

export class SaveWorkflowViewCommand extends Command.Service<SaveWorkflowViewCommand>()("workbench/SaveWorkflowView", {
  args: cp.factories.saveWorkflowView.input.fields,
  success: cp.factories.saveWorkflowView.output,
  error: WorkbenchApiError,
  invalidates: () => [RunDetailTag, FactoriesTag],
}) {
  static readonly layer = this.toLayer((config) => api.ask(cp.factories.saveWorkflowView, config));
}

export class ResetWorkflowViewCommand extends Command.Service<ResetWorkflowViewCommand>()("workbench/ResetWorkflowView", {
  args: cp.factories.resetWorkflowView.input.fields,
  success: cp.factories.resetWorkflowView.output,
  error: WorkbenchApiError,
  invalidates: () => [RunDetailTag, FactoriesTag],
}) {
  static readonly layer = this.toLayer((factory) => api.ask(cp.factories.resetWorkflowView, factory));
}

export const RunsQueriesLayer = Layer.mergeAll(
  RunsListQuery.layer,
  WorkflowHierarchyQuery.layer,
  ResumeRunCommand.layer,
  SendWorkflowSignalCommand.layer,
  UploadAttachmentsCommand.layer,
  SaveWorkflowViewCommand.layer,
  ResetWorkflowViewCommand.layer,
);
