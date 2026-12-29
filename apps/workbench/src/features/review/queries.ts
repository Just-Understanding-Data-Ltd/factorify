import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { AnnotationVerdictSchema, ContestSchema, PreferenceSchema, RemarksSchema, ReviewSettingsSchema, ReviewVerdictSchema } from "@factorify/sdk/protocol";
import { Effect, Layer, Schema } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { outlastsDoubleClick } from "@wb/lib/double-click";
import { WorkbenchApiError } from "@wb/lib/errors";
import { asking } from "@wb/lib/queries";
import { optStr } from "@wb/lib/field-schemas";
import { AnnotateTag, DashboardTag, FactoriesTag, QueueTag, RunDetailTag, WorkflowsTag } from "@wb/lib/tags";

export class ApprovalsQuery extends Query.Service<ApprovalsQuery>()("workbench/Approvals", {
  success: cp.approvals.listApprovals.output.fields.approvals,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [AnnotateTag, QueueTag, DashboardTag],
}) {
  static readonly layer = this.toLayer(() => Effect.map(api.ask(cp.approvals.listApprovals, {}), ({ approvals }) => approvals));
}

/** Everything a person needs to judge a run. */
export class ReviewQuery extends Query.Service<ReviewQuery>()("workbench/Review", {
  args: cp.runs.reviewRun.input.fields,
  success: cp.runs.reviewRun.output,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [RunDetailTag, AnnotateTag],
}) {
  static readonly layer = this.toLayer((run) => api.ask(cp.runs.reviewRun, run));
}

/** The HTML of a review's own surface that its run published as a file, by the address it is served at. */
export class SurfaceFileQuery extends Query.Service<SurfaceFileQuery>()("workbench/SurfaceFile", {
  args: { url: Schema.String },
  success: Schema.String,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [RunDetailTag, AnnotateTag],
}) {
  static readonly layer = this.toLayer(({ url }) => api.readText(url));
}

/** Two results side by side. Which is which is in it once somebody has answered. */
export class ComparisonQuery extends Query.Service<ComparisonQuery>()("workbench/Comparison", {
  args: cp.comparisons.getComparison.input.fields,
  success: cp.comparisons.getComparison.output,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [RunDetailTag, AnnotateTag],
}) {
  static readonly layer = this.toLayer((comparison) => api.ask(cp.comparisons.getComparison, comparison));
}

/** How often each arm and version was preferred over another. */
export class ContestsQuery extends Query.Service<ContestsQuery>()("workbench/Contests", {
  args: { factoryId: optStr },
  success: Schema.Array(ContestSchema),
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [AnnotateTag],
}) {
  static readonly layer = this.toLayer((filter) => Effect.map(api.ask(cp.comparisons.tallyComparisons, filter), ({ contests }) => contests));
}

/** What people said about runs, of all factories unless one is picked. */
export class AnnotationsQuery extends Query.Service<AnnotationsQuery>()("workbench/Annotations", {
  args: { factoryId: optStr, runId: optStr, verdict: Schema.optional(AnnotationVerdictSchema), tag: optStr, search: optStr, cursor: optStr, limit: optStr },
  success: cp.annotations.listAnnotations.output,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [AnnotateTag],
}) {
  static readonly layer = this.toLayer((filter) => api.ask(cp.annotations.listAnnotations, filter));
}

const Done = Schema.Struct({ ok: Schema.Literal(true) });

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
  success: Done,
  error: WorkbenchApiError,
  invalidates: () => [AnnotateTag, QueueTag, WorkflowsTag, DashboardTag, RunDetailTag],
}) {
  static readonly layer = this.toLayer((answer) => outlastsDoubleClick(api.submitReview(answer)));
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
  static readonly layer = this.toLayer((answer) => outlastsDoubleClick(api.answerComparison(answer)));
}

/** Decides what becomes of the runs that were compared, one after the other. */
export class DecideComparedCommand extends Command.Service<DecideComparedCommand>()("workbench/DecideCompared", {
  args: {
    decisions: Schema.Array(Schema.Struct({ runId: Schema.String, factoryId: Schema.String, approvalId: Schema.NullOr(Schema.String), verdict: Schema.Literals(["good", "bad"]) })),
  },
  success: Done,
  error: WorkbenchApiError,
  invalidates: () => [AnnotateTag, QueueTag, WorkflowsTag, DashboardTag, RunDetailTag],
}) {
  static readonly layer = this.toLayer(({ decisions }) => outlastsDoubleClick(Effect.as(Effect.forEach(decisions, api.submitReview, { discard: true }), { ok: true })));
}

export class SaveReviewSettingsCommand extends Command.Service<SaveReviewSettingsCommand>()("workbench/SaveReviewSettings", {
  args: { factoryId: Schema.String, settings: ReviewSettingsSchema },
  success: cp.factories.saveReviewSettings.output,
  error: WorkbenchApiError,
  invalidates: () => [AnnotateTag],
}) {
  static readonly layer = this.toLayer(({ factoryId, settings }) => api.ask(cp.factories.saveReviewSettings, { ...settings, factoryId }));
}

export class ResetReviewSettingsCommand extends Command.Service<ResetReviewSettingsCommand>()("workbench/ResetReviewSettings", asking(cp.factories.resetReviewSettings, [AnnotateTag])) {
  static readonly layer = this.toLayer((factory) => api.ask(cp.factories.resetReviewSettings, factory));
}

/** What the work of the factories is judged by. */
export class RubricsQuery extends Query.Service<RubricsQuery>()("workbench/Rubrics", {
  success: cp.factories.listFactories.output.fields.rubrics,
  error: WorkbenchApiError,
  staleTime: "1 minute",
  tags: [FactoriesTag],
}) {
  static readonly layer = this.toLayer(() => Effect.map(api.ask(cp.factories.listFactories, {}), ({ rubrics }) => rubrics));
}

/** Who approves a factory's work, and what its code says about that. */
export const FactoryApprovalSchema = cp.factories.setApproval.output.fields.approval;

/** Says who approves a factory's work from now on; without a rule, the one that its code says. */
export class ChooseApprovalCommand extends Command.Service<ChooseApprovalCommand>()("workbench/ChooseApproval", {
  args: { factoryId: Schema.String, rule: Schema.NullOr(FactoryApprovalSchema.fields.byCode) },
  success: cp.factories.setApproval.output,
  error: WorkbenchApiError,
  invalidates: () => [FactoriesTag, DashboardTag],
}) {
  static readonly layer = this.toLayer(({ factoryId, rule }) =>
    rule ? api.ask(cp.factories.setApproval, { factoryId, ...rule }) : api.ask(cp.factories.resetApproval, { factoryId }),
  );
}

/** Has the runs of these factories wait for nobody from now on. */
export class NeverWaitCommand extends Command.Service<NeverWaitCommand>()("workbench/NeverWait", {
  args: { factoryIds: Schema.Array(Schema.String) },
  success: Done,
  error: WorkbenchApiError,
  invalidates: () => [FactoriesTag, DashboardTag],
}) {
  static readonly layer = this.toLayer(({ factoryIds }) =>
    Effect.as(Effect.forEach(factoryIds, (factoryId) => api.ask(cp.factories.setApproval, { factoryId, mode: "review_after" }), { discard: true }), { ok: true }),
  );
}

/** Lets the runs of these factories go on that wait although their factory no longer asks. Says how many did, and how many still wait. */
export class LetGoOnCommand extends Command.Service<LetGoOnCommand>()("workbench/LetGoOn", {
  args: { factoryIds: Schema.Array(Schema.String) },
  success: Schema.Struct({ wentOn: Schema.Finite, waiting: Schema.Finite }),
  error: WorkbenchApiError,
  invalidates: () => [AnnotateTag, QueueTag, WorkflowsTag, DashboardTag, RunDetailTag],
}) {
  static readonly layer = this.toLayer(({ factoryIds }) =>
    Effect.map(Effect.forEach(factoryIds, (factoryId) => api.ask(cp.factories.applyApproval, { factoryId })), (answers) => ({
      wentOn: answers.reduce((sum, { wentOn }) => sum + wentOn, 0),
      waiting: answers.reduce((sum, { waiting }) => sum + waiting, 0),
    })),
  );
}

export const ReviewQueriesLayer = Layer.mergeAll(
  ApprovalsQuery.layer,
  ReviewQuery.layer,
  SurfaceFileQuery.layer,
  ComparisonQuery.layer,
  ContestsQuery.layer,
  AnnotationsQuery.layer,
  SubmitReviewCommand.layer,
  OpenComparisonCommand.layer,
  AnswerComparisonCommand.layer,
  DecideComparedCommand.layer,
  SaveReviewSettingsCommand.layer,
  ResetReviewSettingsCommand.layer,
  RubricsQuery.layer,
  ChooseApprovalCommand.layer,
  NeverWaitCommand.layer,
  LetGoOnCommand.layer,
);
