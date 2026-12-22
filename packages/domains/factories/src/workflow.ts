import { Effect, Schema } from "effect";
import { Activity, DurableDeferred, Workflow } from "effect/workflow";
import { ApprovalResolutionSchema } from "@tx-agent-kit/factory-runs";
export {
  ApprovalResolutionSchema,
  HUMAN_APPROVAL_SIGNAL,
  humanApprovalSignalName,
  isHumanApprovalSignal,
  parseHumanApprovalSignalPayload,
  type ApprovalResolution,
} from "@tx-agent-kit/factory-runs";

export type ApprovalMode = "needs_human_approve" | "auto_approve";
export interface ApprovalGateConfig {
  readonly mode: ApprovalMode;
  readonly autoApproveIf?: {
    /** The score to reach. Without one, work that nothing scored passes too. */
    readonly minRubricScore?: number | undefined;
    readonly maxBlockers?: number;
    readonly requireDeterministicPass?: boolean;
  };
  readonly fallbackOnConditionFail?: "needs_human_approve" | "reject" | "rewind";
}

export interface GateMetricsInput {
  /** Undefined when nothing scored the work. */
  readonly rubricScore0to100: number | undefined;
  readonly blockerCount: number;
  readonly deterministicPassed: boolean;
}

export type GateEvaluation =
  | { readonly action: "auto_approved"; readonly reason: string }
  | { readonly action: "needs_human_approve"; readonly reason: string }
  | { readonly action: "rejected"; readonly reason: string }
  | { readonly action: "rewind"; readonly reason: string };

export const evaluateApprovalGate = (
  gate: ApprovalGateConfig,
  metrics: GateMetricsInput,
): GateEvaluation => {
  if (gate.mode === "needs_human_approve") {
    return { action: "needs_human_approve", reason: "Gate requires explicit human approval" };
  }
  const cond = gate.autoApproveIf;
  const minScore = cond?.minRubricScore;
  const maxBlockers = cond?.maxBlockers ?? Number.MAX_SAFE_INTEGER;
  const requireDet = cond?.requireDeterministicPass ?? false;

  const score = metrics.rubricScore0to100;
  const passesScore = minScore === undefined || (score !== undefined && score >= minScore);
  const scored = score === undefined ? "no score" : `score ${score}`;
  const passesBlockers = metrics.blockerCount <= maxBlockers;
  const passesDet = !requireDet || metrics.deterministicPassed;

  if (passesScore && passesBlockers && passesDet) {
    return {
      action: "auto_approved",
      reason: `Auto-approved (${scored}${minScore === undefined ? "" : ` >= ${minScore}`}, blockers ${metrics.blockerCount} <= ${maxBlockers})`,
    };
  }

  const fallback = gate.fallbackOnConditionFail ?? "needs_human_approve";
  if (fallback === "reject") {
    return {
      action: "rejected",
      reason: `Auto-approve criteria missed (${scored}, blockers ${metrics.blockerCount})`,
    };
  }
  if (fallback === "rewind") {
    return {
      action: "rewind",
      reason: `Auto-approve criteria missed; rewinding stage`,
    };
  }
  return {
    action: "needs_human_approve",
    reason: `Auto-approve criteria missed; routed to human review`,
  };
};

/**
 * Generic Temporal-equivalent workflow signal envelope backed by effect/workflow DurableDeferred.
 * Human approvals ("human_approval" / "human_approval:<gateId>") are a typed specialization of this
 * primitive; their names and payloads belong to the run's signals, in @tx-agent-kit/factory-runs.
 */
export const WorkflowSignalEnvelopeSchema = Schema.Struct({
  signalName: Schema.String,
  payloadJson: Schema.String,
  sender: Schema.String,
  note: Schema.optional(Schema.String),
  deliveredAt: Schema.String,
});
export type WorkflowSignalEnvelope = typeof WorkflowSignalEnvelopeSchema.Type;

export const WorkflowSignalDeferred = DurableDeferred.make("FactorifyWorkflowSignal", {
  success: WorkflowSignalEnvelopeSchema,
});

export const makeWorkflowSignalDeferred = <S extends Schema.Top>(
  signalName: string,
  payloadSchema: S,
) =>
  DurableDeferred.make(`FactorifySignal:${signalName}`, {
    success: payloadSchema,
  });

export const HumanApprovalDeferred = DurableDeferred.make("FactorifyHumanApproval", {
  success: ApprovalResolutionSchema,
});

export const FactoryGateWorkflowPayload = Schema.Struct({
  runId: Schema.String,
  gateId: Schema.String,
  mode: Schema.Literals(["needs_human_approve", "auto_approve"]),
  minRubricScore: Schema.Number,
  maxBlockers: Schema.Number,
  requireDeterministicPass: Schema.Boolean,
  rubricScore0to100: Schema.Number,
  blockerCount: Schema.Number,
  deterministicPassed: Schema.Boolean,
});

export const FactoryGateWorkflowResult = Schema.Struct({
  runId: Schema.String,
  gateId: Schema.String,
  decision: Schema.Literals(["approved", "rejected", "rewind"]),
  modeApplied: Schema.Literals(["auto_approve", "needs_human_approve"]),
  reviewer: Schema.String,
  note: Schema.optional(Schema.String),
});

export const FactoryGateWorkflow = Workflow.make("FactorifyGateWorkflow", {
  payload: FactoryGateWorkflowPayload,
  success: FactoryGateWorkflowResult,
  idempotencyKey: (payload) => `${payload.runId}:${payload.gateId}`,
});

export const FactoryGateWorkflowLive = FactoryGateWorkflow.toLayer((payload) =>
  Effect.gen(function* () {
    const decisionStep = yield* Activity.make({
      name: `evaluate-${payload.gateId}`,
      success: Schema.Struct({
        action: Schema.Literals(["auto_approved", "needs_human_approve", "rejected", "rewind"]),
        reason: Schema.String,
      }),
      execute: Effect.succeed(
        evaluateApprovalGate(
          {
            mode: payload.mode,
            autoApproveIf: {
              minRubricScore: payload.minRubricScore,
              maxBlockers: payload.maxBlockers,
              requireDeterministicPass: payload.requireDeterministicPass,
            },
            fallbackOnConditionFail: "needs_human_approve",
          },
          {
            rubricScore0to100: payload.rubricScore0to100,
            blockerCount: payload.blockerCount,
            deterministicPassed: payload.deterministicPassed,
          },
        ),
      ),
    });

    if (decisionStep.action === "auto_approved") {
      return {
        runId: payload.runId,
        gateId: payload.gateId,
        decision: "approved" as const,
        modeApplied: "auto_approve" as const,
        reviewer: "system:auto_approve",
        note: decisionStep.reason,
      };
    }

    const human = yield* DurableDeferred.await(HumanApprovalDeferred);
    return {
      runId: payload.runId,
      gateId: payload.gateId,
      decision: human.decision,
      modeApplied: "needs_human_approve" as const,
      reviewer: human.reviewer,
      ...(human.note !== undefined ? { note: human.note } : {}),
    };
  }),
);
