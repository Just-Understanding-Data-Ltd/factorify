/** The rule a factory judges a run's work by when it comes to a review: pass it, or ask a person. */
export interface ApprovalGateConfig {
  readonly mode: "needs_human_approve" | "auto_approve";
  readonly autoApproveIf?: {
    /** The score to reach. Without one, work that nothing scored passes too. */
    readonly minRubricScore?: number | undefined;
    readonly maxBlockers?: number;
  };
}

export interface GateMetricsInput {
  /** Undefined when nothing scored the work. */
  readonly rubricScore0to100: number | undefined;
  readonly blockerCount: number;
}

export interface GateEvaluation {
  readonly action: "auto_approved" | "needs_human_approve";
  readonly reason: string;
}

export const evaluateApprovalGate = (gate: ApprovalGateConfig, metrics: GateMetricsInput): GateEvaluation => {
  if (gate.mode === "needs_human_approve") {
    return { action: "needs_human_approve", reason: "Gate requires explicit human approval" };
  }
  const minScore = gate.autoApproveIf?.minRubricScore;
  const maxBlockers = gate.autoApproveIf?.maxBlockers ?? Number.MAX_SAFE_INTEGER;
  const { rubricScore0to100: score, blockerCount } = metrics;
  const passesScore = minScore === undefined || (score !== undefined && score >= minScore);
  if (!passesScore || blockerCount > maxBlockers) {
    return { action: "needs_human_approve", reason: "Auto-approve criteria missed; routed to human review" };
  }
  const scored = score === undefined ? "no score" : `score ${score}`;
  const atLeast = minScore === undefined ? "" : ` >= ${minScore}`;
  return { action: "auto_approved", reason: `Auto-approved (${scored}${atLeast}, blockers ${blockerCount} <= ${maxBlockers})` };
};
