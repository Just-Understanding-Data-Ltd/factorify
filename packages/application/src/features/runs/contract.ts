import { AgentMessageSchema, AgentSessionSchema, AgentStreamItemSchema } from "@domains/agents/api";
import { WorkflowDetailViewConfigSchema } from "@domains/factories/api";
import {
  AttachmentRefSchema,
  ChildWorkflowNodeSchema,
  ChildWorkflowSpawnInputSchema,
  FactoryEventRowSchema,
  PendingApprovalSchema,
  PlannedAgentSchema,
  RUN_STATUSES,
  RunActivitySchema,
  RunAnswerSchema,
  RunArtifactSchema,
  RunBreadcrumbNode,
  RunMetricSchema,
  RunSpanSchema,
  WorkflowSignalSchema,
} from "@domains/factory-runs/api";
import { Schema } from "effect";
import { ReviewSubjectSchema, RunEntrySchema } from "@factorify/sdk/protocol";
import { RunDiagnosisSchema, WaitingReviewsSchema } from "../../platform/schemas-diagnosis";
import { RunControlInputSchema, RunFields, RunResumeInputSchema } from "../../platform/schemas-execution";
import { contract, DELETE, QueryFlag, QueryText, QueryWholeNumber, QueryWorkspace, RunIdInput, SPENDS, WORKSPACE_SPENT } from "../../platform/contract";

const RunWithPassMarkSchema = Schema.Struct({ ...RunFields, pass_threshold: Schema.Finite }).annotate({ identifier: "RunWithPassMark" });
const Activities = Schema.Array(RunActivitySchema);
/** The models that the run was set up with, one for each agent. A step may still ask another. */
const PlannedAgents = Schema.Array(PlannedAgentSchema);
/** Who answered so far, whom each answer was meant for, and why it was somebody else. */
const Answers = Schema.Array(RunAnswerSchema);
const FromStatus = Schema.Literals(RUN_STATUSES);

export const getRun = contract({
  id: "runs.get",
  summary: "Read one run with its artifacts, metrics, sessions, spans, recent events, activities and messages.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId" },
  input: RunIdInput,
  output: Schema.Struct({
    run: RunWithPassMarkSchema,
    agents: PlannedAgents,
    answers: Answers,
    childCount: Schema.Finite,
    artifacts: Schema.Array(RunArtifactSchema),
    metrics: Schema.Array(RunMetricSchema),
    sessions: Schema.Array(AgentSessionSchema),
    spans: Schema.Array(RunSpanSchema),
    events: Schema.Array(FactoryEventRowSchema),
    activities: Activities,
    messages: Schema.Array(AgentMessageSchema),
  }),
});

export const getRunHierarchy = contract({
  id: "runs.hierarchy",
  summary: "Read a run's sub-workflow tree, breadcrumb, activities, events, transcript, signals and pending approvals.",
  details: "`childrenTree` holds at most 200 runs, the nearest and oldest first, and `signals` the newest 200.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/runs/:runId/hierarchy" },
  input: Schema.Struct({
    runId: Schema.String,
    eventLimit: QueryWholeNumber(500, "How many events, from 10 to 1000."),
    sessionId: QueryText("Only the messages and stream items of this agent session."),
    withoutTranscript: QueryFlag("true to leave `agentThread` and `streamItems` empty, for a reader who asks for each conversation by itself."),
  }),
  output: Schema.Struct({
    run: RunWithPassMarkSchema,
    /** Both absent from an older control plane. */
    agents: Schema.optionalKey(PlannedAgents),
    answers: Schema.optionalKey(Answers),
    /** What its factory is called, and the arm it was made with, if there was one. Absent from an older control plane. */
    factoryName: Schema.optionalKey(Schema.String),
    armSlug: Schema.optionalKey(Schema.String),
    /** The providers that a key paid for an answer, and that did not say what it cost, so the run's cost leaves that out. Absent when there is none. */
    unpricedProviders: Schema.optionalKey(Schema.Array(Schema.String)),
    breadcrumb: Schema.Array(RunBreadcrumbNode),
    childrenTree: Schema.Array(ChildWorkflowNodeSchema),
    activities: Activities,
    spans: Schema.Array(RunSpanSchema),
    events: Schema.Array(FactoryEventRowSchema),
    /** Whether the run has older events than these. Absent from an older control plane. */
    moreEvents: Schema.optionalKey(Schema.Boolean),
    /** Where its changed workflow first left out something that it had finished. */
    diverged: Schema.optionalKey(Schema.Struct({ name: Schema.String, insteadOf: Schema.String, at: Schema.String })),
    sessions: Schema.Array(AgentSessionSchema),
    agentThread: Schema.Array(AgentMessageSchema),
    streamItems: Schema.Array(AgentStreamItemSchema),
    signals: Schema.Array(WorkflowSignalSchema),
    workflowViewConfig: Schema.toType(WorkflowDetailViewConfigSchema),
    pendingApprovals: Schema.Array(PendingApprovalSchema),
  }),
});

export const listRunEntries = contract({
  id: "runs.entries",
  summary: "List what a run's typed workflow has done and waits for, in the order it started, with the entries it was sent back past.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/entries" },
  input: RunIdInput,
  output: Schema.Struct({ entries: Schema.Array(Schema.toType(RunEntrySchema)) }),
});

export const reviewRun = contract({
  id: "runs.review",
  summary: "Read everything a person needs to judge a run: its input, files, steps and scores, the review that waits, what was said before, a result to compare it with, and the review page's settings.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/review" },
  input: Schema.Struct({
    ...RunIdInput.fields,
    entry: QueryText("The review to read, by the name of its entry, also when it no longer waits. By default the one that has waited longest."),
  }),
  output: Schema.toType(ReviewSubjectSchema),
});

export const diagnoseRun = contract({
  id: "runs.diagnose",
  summary: "Say in plain words why a run is where it is: what it waits for, what keeps it from running or why it failed, and what to do about it.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/diagnosis" },
  input: RunIdInput,
  output: RunDiagnosisSchema,
});

export const listWaitingReviews = contract({
  id: "runs.reviews",
  summary: "List the runs that wait for a person to decide, the longest first, with their score and the steps each may be sent back to.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/reviews" },
  input: Schema.Struct({ factoryId: QueryText("Only the runs of this factory."), workspaceId: QueryWorkspace }),
  output: WaitingReviewsSchema,
});

export const spawnChildRun = contract({
  id: "runs.spawnChild",
  summary: "Spawn a sub-workflow run under a parent run's step.",
  details: "Children go up to 8 levels deep. The same child again answers with the run there is, and creates nothing. An input that the child's factory cannot take is refused: `input` of factories.get says what it takes. The child belongs to the workspace of its parent, unless `workspaceId` names another.",
  auth: "tailscale-operator",
  // The body's runId names the child, so the parent's path parameter has its own name.
  http: {
    method: "POST",
    path: "/v1/runs/:parentRunId/children",
    successStatus: 201,
    otherStatuses: { 402: WORKSPACE_SPENT, 409: "The parent has ended, or the `runId` belongs to another run" },
  },
  input: Schema.Struct({ parentRunId: Schema.String, ...ChildWorkflowSpawnInputSchema.fields }),
  output: Schema.Struct({
    ok: Schema.Literal(true),
    childRunId: Schema.String,
    parentRunId: Schema.String,
    parentStageId: Schema.String,
    rootRunId: Schema.String,
    depth: Schema.Finite,
    activityId: Schema.String,
    status: Schema.String,
  }),
  effects: SPENDS,
});

export const listRunActivities = contract({
  id: "runs.listActivities",
  summary: "List a run's activities, optionally for one step, also grouped by step.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/activities" },
  input: Schema.Struct({ runId: Schema.String, stageId: QueryText("Only those of this step.") }),
  output: Schema.Struct({ runId: Schema.String, activities: Activities }),
});

export const listRunAttachments = contract({
  id: "runs.listAttachments",
  summary: "List the images and clips uploaded to a run, with the URL each is served at.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/attachments" },
  input: RunIdInput,
  output: Schema.Struct({
    runId: Schema.String,
    attachments: Schema.Array(Schema.Struct({ ...AttachmentRefSchema.fields, runId: Schema.String, backend: Schema.String, createdAt: Schema.String })),
  }),
});

export const resumeRun = contract({
  id: "runs.resume",
  summary: "Resume a run from one of its steps (without one it carries on where it failed), or fork its agent session, optionally with a prompt and attachments.",
  details: "`fromStage` names a step of the run. The run forgets that step and everything that started after it finished. Without it, the run forgets only what failed and carries on. A review it waited for is withdrawn.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/runs/:runId/resume",
    otherStatuses: { 409: "A worker holds the run, or it is a proposal of `proposals.create`, which is never resumed" },
  },
  input: Schema.Struct({ ...RunResumeInputSchema.fields, ...RunIdInput.fields }),
  output: Schema.Struct({
    ok: Schema.Literal(true),
    runId: Schema.String,
    fromStage: Schema.String,
    status: Schema.Literal("queued"),
    mode: Schema.Literals(["resume", "fork"]),
    sessionId: Schema.NullOr(Schema.String),
    parentSessionId: Schema.NullOr(Schema.String),
    nativeSessionId: Schema.NullOr(Schema.String),
    messageId: Schema.NullOr(Schema.String),
    attachmentCount: Schema.Finite,
  }),
  effects: { ...SPENDS, destructive: true },
});

export const cancelRun = contract({
  id: "runs.cancel",
  summary:
    "Cancel a run: at once when no worker holds it, otherwise by a durable request that ends it cancelled when its attempt completes.",
  details:
    "Its open child runs do what their parent-close policy says: be cancelled, be terminated or carry on. No step of a compensation of its workflow runs: those are for a workflow that fails.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/runs/:runId/cancel",
    status: ({ status }: { readonly status: "cancelled" | "cancel_requested" }) => (status === "cancelled" ? 200 : 202),
    otherStatuses: { 202: "A worker holds the run: it ends cancelled when its attempt completes", 409: "The run has ended" },
  },
  input: Schema.Struct({ ...RunControlInputSchema.fields, ...RunIdInput.fields }),
  output: Schema.Struct({
    ok: Schema.Literal(true),
    runId: Schema.String,
    status: Schema.Literals(["cancelled", "cancel_requested"]),
    fromStatus: FromStatus,
    /** Whether the run had been asked to cancel already. */
    duplicate: Schema.Boolean,
  }),
  effects: DELETE,
});

export const terminateRun = contract({
  id: "runs.terminate",
  summary: "Terminate an open run at once and take it off its worker, whose later completion is refused.",
  details: "What the attempt had cost still counts. Its open child runs do what their parent-close policy says: be cancelled, be terminated or carry on.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/runs/:runId/terminate",
    otherStatuses: { 409: "The run has ended" },
  },
  input: Schema.Struct({ ...RunControlInputSchema.fields, ...RunIdInput.fields }),
  output: Schema.Struct({ ok: Schema.Literal(true), runId: Schema.String, status: Schema.Literal("terminated"), fromStatus: FromStatus }),
  effects: DELETE,
});

export const contracts = [
  getRun,
  getRunHierarchy,
  listRunEntries,
  reviewRun,
  diagnoseRun,
  listWaitingReviews,
  spawnChildRun,
  listRunActivities,
  listRunAttachments,
  resumeRun,
  cancelRun,
  terminateRun,
] as const;
