export interface ParetoArmCandidate {
  readonly armId: string;
  readonly slug: string;
  readonly parentArmId: string | null;
  readonly optimizer: "human" | "gepa" | "mipro";
  readonly status: "candidate" | "active" | "paused" | "retired";
  readonly quality0to1: number;       // Higher is better (rubric + human calibrated)
  readonly humanAgreement0to1: number; // Higher is better
  readonly costUsdPerPass: number;    // Lower is better
  readonly avgWallSec: number;        // Lower is better
  readonly trials: number;
}

/**
 * Returns true if arm `a` Pareto-dominates arm `b` across all 4 factory objectives
 * (at least as good on every objective, strictly better on at least one).
 */
export const dominates = (
  a: ParetoArmCandidate,
  b: ParetoArmCandidate,
): boolean => {
  const geAll =
    a.quality0to1 >= b.quality0to1 &&
    a.humanAgreement0to1 >= b.humanAgreement0to1 &&
    a.costUsdPerPass <= b.costUsdPerPass &&
    a.avgWallSec <= b.avgWallSec;
  const gtOne =
    a.quality0to1 > b.quality0to1 ||
    a.humanAgreement0to1 > b.humanAgreement0to1 ||
    a.costUsdPerPass < b.costUsdPerPass ||
    a.avgWallSec < b.avgWallSec;
  return geAll && gtOne;
};

/** Compute the non-dominated GEPA Pareto Frontier of arms (ignoring retired arms). */
export const computeParetoFrontier = (
  arms: ReadonlyArray<ParetoArmCandidate>,
): ReadonlyArray<ParetoArmCandidate> => {
  const eligible = arms.filter((a) => a.status !== "retired" && a.trials > 0);
  return eligible.filter(
    (cand) => !eligible.some((other) => other.armId !== cand.armId && dominates(other, cand)),
  );
};

export interface TraceFeedbackItem {
  readonly runId: string;
  readonly stageId: string;
  readonly rubricScore0to100: number;
  readonly failedCriteria: ReadonlyArray<string>;
  readonly humanNote?: string;
  readonly gateError?: string;
}

export interface StagePromptSignature {
  readonly stageId: string;
  readonly immutableInvariants: ReadonlyArray<string>;
  readonly mutableInstructions: string;
  readonly fewShotDemos: ReadonlyArray<{ readonly runId: string; readonly summary: string }>;
}

/**
 * Builds a structured GEPA reflective mutation prompt from rich execution traces,
 * explicitly locking `immutableInvariants` so self-modification never drops safety/accuracy rules.
 */
export const buildGepaReflectionPrompt = (params: {
  readonly factorySlug: string;
  readonly parentArmSlug: string;
  readonly signature: StagePromptSignature;
  readonly failingTraces: ReadonlyArray<TraceFeedbackItem>;
}): string => {
  const invariants = params.signature.immutableInvariants
    .map((inv, i) => `${i + 1}. [IMMUTABLE] ${inv}`)
    .join("\n");
  const traces = params.failingTraces
    .map(
      (t) =>
        `- Run ${t.runId} (score ${t.rubricScore0to100}/100): failed=[${t.failedCriteria.join(", ")}]` +
        (t.gateError ? ` gate="${t.gateError}"` : "") +
        (t.humanNote ? ` humanNote="${t.humanNote}"` : ""),
    )
    .join("\n");
  return [
    `GEPA REFLECTIVE MUTATION for factory "${params.factorySlug}", stage "${params.signature.stageId}" (parent arm: ${params.parentArmSlug}).`,
    "",
    "IMMUTABLE INVARIANTS (MUST NOT BE REMOVED OR WEAKENED):",
    invariants,
    "",
    "CURRENT MUTABLE INSTRUCTIONS:",
    params.signature.mutableInstructions,
    "",
    "RECENT FAILURE / DISAGREEMENT TRACES:",
    traces,
    "",
    "TASK: Diagnose the shared root cause across these traces and propose ONE focused, concise revision to MUTABLE INSTRUCTIONS only. Return JSON { diagnosis, proposedMutableInstructions, expectedGain }.",
  ].join("\n");
};

export interface GoldenRunCandidate {
  readonly runId: string;
  readonly rubricScore0to100: number;
  readonly passed: boolean;
  readonly humanVerdict?: "good" | "bad" | "needs-edit" | null;
  readonly summary: string;
}

/** MIPROv2 few-shot demo harvester: selects top verified golden examples for a stage. */
export const harvestGoldenFewShots = (
  runs: ReadonlyArray<GoldenRunCandidate>,
  maxDemos = 4,
  minScore = 88,
): ReadonlyArray<{ readonly runId: string; readonly summary: string }> => {
  const eligible = runs
    .filter(
      (r) =>
        r.passed &&
        r.rubricScore0to100 >= minScore &&
        r.humanVerdict !== "bad" &&
        r.humanVerdict !== "needs-edit",
    )
    .sort((a, b) => {
      const aHuman = a.humanVerdict === "good" ? 1 : 0;
      const bHuman = b.humanVerdict === "good" ? 1 : 0;
      if (aHuman !== bHuman) return bHuman - aHuman;
      return b.rubricScore0to100 - a.rubricScore0to100;
    });
  return eligible.slice(0, maxDemos).map((r) => ({
    runId: r.runId,
    summary: r.summary,
  }));
};
