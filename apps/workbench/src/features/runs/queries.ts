import { AttachmentRefSchema } from "@factorify/application/control-plane/schemas";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer, Schema } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { asking } from "@wb/lib/queries";
import { optBool, optStr } from "@wb/lib/field-schemas";
import { AnnotateTag, ConversationTag, DashboardTag, EventsTag, FactoriesTag, QueueTag, RunDetailTag, SessionsTag, WorkflowsTag } from "@wb/lib/tags";
import { AgentConversationSchema, WorkflowHierarchyDataSchema } from "@wb/lib/types";

export class RunsListQuery extends Query.Service<RunsListQuery>()("workbench/RunsList", {
  args: {
    factoryId: optStr,
    workspaceId: optStr,
    status: optStr,
    bucket: optStr,
    stage: optStr,
    search: optStr,
    order: optStr,
    cursor: optStr,
    rootsOnly: optBool,
    limit: Schema.Number,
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
    args: { runId: Schema.String },
    success: WorkflowHierarchyDataSchema,
    error: WorkbenchApiError,
    staleTime: "5 seconds",
    tags: [RunDetailTag],
  },
) {
  static readonly layer = this.toLayer(api.getWorkflowHierarchy);
}

/** One conversation of a run with an agent. It is read again for each piece that the agent says, and the run is not. */
export class ConversationQuery extends Query.Service<ConversationQuery>()("workbench/Conversation", {
  args: { runId: Schema.String, sessionId: optStr, stageId: optStr },
  success: AgentConversationSchema,
  error: WorkbenchApiError,
  staleTime: "5 seconds",
  tags: [ConversationTag, RunDetailTag],
}) {
  static readonly layer = this.toLayer(api.getConversation);
}
/** The same conversation is asked for in the same way wherever it is read, so that it is read once. */
export const conversationArgs = ({ runId, sessionId, stageId }: { readonly runId: string; readonly sessionId: string | null; readonly stageId: string }) => ({
  runId,
  ...(sessionId === null ? {} : { sessionId }),
  ...(stageId === "" ? {} : { stageId }),
});

export class ResumeRunCommand extends Command.Service<ResumeRunCommand>()("workbench/ResumeRun", asking(cp.runs.resumeRun, [RunDetailTag, WorkflowsTag, SessionsTag, QueueTag, EventsTag])) {
  static readonly layer = this.toLayer((resume) => api.ask(cp.runs.resumeRun, resume));
}

export class SendWorkflowSignalCommand extends Command.Service<SendWorkflowSignalCommand>()("workbench/SendWorkflowSignal", asking(cp.workflowSignals.sendRunSignal, [RunDetailTag, DashboardTag, EventsTag])) {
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

export class SaveWorkflowViewCommand extends Command.Service<SaveWorkflowViewCommand>()("workbench/SaveWorkflowView", asking(cp.factories.saveWorkflowView, [RunDetailTag, FactoriesTag])) {
  static readonly layer = this.toLayer((config) => api.ask(cp.factories.saveWorkflowView, config));
}

export class ResetWorkflowViewCommand extends Command.Service<ResetWorkflowViewCommand>()("workbench/ResetWorkflowView", asking(cp.factories.resetWorkflowView, [RunDetailTag, FactoriesTag])) {
  static readonly layer = this.toLayer((factory) => api.ask(cp.factories.resetWorkflowView, factory));
}

const GRAPH_FOLDED = "factorify.graph-folded";

/** Whether the graph over a run's entries is folded away. The browser remembers it, so the next run opens the same way. */
export class GraphFoldedQuery extends Query.Service<GraphFoldedQuery>()("workbench/GraphFolded", { success: Schema.Boolean, staleTime: "Infinity" }) {
  // A browser that keeps nothing for a page may refuse to be asked.
  static readonly layer = this.toLayer(() => Effect.orElseSucceed(Effect.try(() => localStorage.getItem(GRAPH_FOLDED) === "true"), () => false));
}

export class FoldGraphCommand extends Command.Service<FoldGraphCommand>()("workbench/FoldGraph", {
  args: { folded: Schema.Boolean },
  invalidates: () => [GraphFoldedQuery],
  writes: (_, { folded }) => [GraphFoldedQuery.set({}, folded)],
}) {
  static readonly layer = this.toLayer(({ folded }) => Effect.ignore(Effect.try(() => localStorage.setItem(GRAPH_FOLDED, `${folded}`))));
}

export const RunsQueriesLayer = Layer.mergeAll(
  RunsListQuery.layer,
  WorkflowHierarchyQuery.layer,
  ConversationQuery.layer,
  ResumeRunCommand.layer,
  SendWorkflowSignalCommand.layer,
  UploadAttachmentsCommand.layer,
  SaveWorkflowViewCommand.layer,
  ResetWorkflowViewCommand.layer,
  GraphFoldedQuery.layer,
  FoldGraphCommand.layer,
);
