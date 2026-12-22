/** The rule a factory judges a run's work by when it comes to a review: pass it, or ask a person. */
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
      reason: `Auto-approve criteria missed; rewinding`,
    };
  }
  return {
    action: "needs_human_approve",
    reason: `Auto-approve criteria missed; routed to human review`,
  };
};
