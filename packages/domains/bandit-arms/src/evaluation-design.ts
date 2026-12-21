import { createHash } from "node:crypto";
import type { Effect } from "effect";
import { argMax, makePrng, sampleBeta } from "./allocator";

export type ArmRole = "baseline" | "mipro" | "gepa" | "explore";

/** Common outer-loop path port: generate(brief) -> asset so adding/retiring arms is config, not code surgery. */
export interface GenerationBrief {
  readonly runId: string;
  readonly factoryId: string;
  readonly title: string;
  readonly payloadJson: string;
}

export interface GeneratedAsset {
  readonly uri: string;
  readonly sha256: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly costMillicents: number;
}

export interface GenerationPathPort<E = never> {
  readonly pathId: string;
  readonly version: number;
  readonly role: ArmRole;
  readonly generate: (brief: GenerationBrief) => Effect.Effect<GeneratedAsset, E>;
}

/** Fixed upfront reward definition locked before evaluation begins. */
export interface FixedRewardDefinition {
  readonly id: string;
  readonly metricKey: string;
  readonly hitThreshold: number;
  readonly comparison: ">=" | ">";
  readonly lockedAt: string;
  readonly definitionSha256: string;
}

export const lockRewardDefinition = (params: {
  readonly id: string;
  readonly metricKey: string;
  readonly hitThreshold: number;
  readonly comparison?: ">=" | ">";
  readonly lockedAt?: string;
}): FixedRewardDefinition => {
  const comparison = params.comparison ?? ">=";
  const lockedAt = params.lockedAt ?? new Date().toISOString();
  const canonical = JSON.stringify({
    id: params.id,
    metricKey: params.metricKey,
    hitThreshold: params.hitThreshold,
    comparison,
  });
  const definitionSha256 = createHash("sha256").update(canonical).digest("hex");
  return {
    id: params.id,
    metricKey: params.metricKey,
    hitThreshold: params.hitThreshold,
    comparison,
    lockedAt,
    definitionSha256,
  };
};

export const evaluateFixedHit = (def: FixedRewardDefinition, value: number): boolean =>
  def.comparison === ">=" ? value >= def.hitThreshold : value > def.hitThreshold;

export interface TwoLevelArmState {
  readonly id: string;
  readonly slug: string;
  readonly role: ArmRole;
  readonly version: number;
  readonly status: "active" | "candidate" | "retired";
  /** Effective Beta parameters: alpha = 1 + hits, beta = 1 + misses (subject to weekly 0.95 decay). */
  readonly alpha: number;
  readonly beta: number;
  readonly windowPosts: number;
}

export interface BetaCredibleInterval {
  readonly mean: number;
  readonly ciLow: number;
  readonly ciHigh: number;
}

/** 95% credible interval for Beta(alpha, beta). */
export const computeBetaCredibleInterval95 = (alpha: number, beta: number): BetaCredibleInterval => {
  const a = Math.max(1, alpha);
  const b = Math.max(1, beta);
  const sum = a + b;
  const mean = a / sum;
  const variance = (a * b) / (sum * sum * (sum + 1));
  const halfWidth = 1.96 * Math.sqrt(variance);
  return {
    mean: Math.round(mean * 1000) / 1000,
    ciLow: Math.max(0, Math.round((mean - halfWidth) * 1000) / 1000),
    ciHigh: Math.min(1, Math.round((mean + halfWidth) * 1000) / 1000),
  };
};

/** Weekly drift handling: multiply alpha & beta by ~0.95 (preserving >= 1 Beta prior floor). */
export const applyWeeklyDriftDecay = (
  arm: TwoLevelArmState,
  decayFactor = 0.95,
): TwoLevelArmState => {
  const hits = Math.max(0, arm.alpha - 1) * decayFactor;
  const misses = Math.max(0, arm.beta - 1) * decayFactor;
  return {
    ...arm,
    alpha: Math.round((1 + hits) * 1000) / 1000,
    beta: Math.round((1 + misses) * 1000) / 1000,
  };
};

/**
 * Outer-loop Thompson Sampling with ~10% minimum allocation floor so no active path starves early.
 */
export const selectOuterLoopArm = (params: {
  readonly arms: ReadonlyArray<TwoLevelArmState>;
  readonly minShareFloor?: number;
  readonly seed?: number;
}): { readonly arm: TwoLevelArmState; readonly reason: "floor" | "thompson"; readonly draw: number } | null => {
  const active = params.arms.filter((a) => a.status === "active");
  const [firstActive, ...restActive] = active;
  if (firstActive === undefined) return null;

  const requestedFloor =
    params.minShareFloor !== undefined && Number.isFinite(params.minShareFloor) ? params.minShareFloor : 0.1;
  const minShare = Math.max(0, Math.min(0.25, 1 / Math.max(1, active.length), requestedFloor));
  const totalPosts = active.reduce((acc, a) => acc + a.windowPosts, 0);

  // Enforce ~10% minimum allocation floor across active arms
  if (totalPosts > 0) {
    const [pick] = active
      .filter((a) => a.windowPosts / totalPosts < minShare)
      .sort((a, b) => a.windowPosts - b.windowPosts);
    if (pick !== undefined) {
      return { arm: pick, reason: "floor", draw: computeBetaCredibleInterval95(pick.alpha, pick.beta).mean };
    }
  } else {
    return { arm: firstActive, reason: "floor", draw: 0.5 };
  }

  const rng = makePrng(params.seed ?? Date.now());
  const { best, bestScore: bestDraw } = argMax(firstActive, restActive, (arm) =>
    sampleBeta(arm.alpha, arm.beta, rng),
  );
  return { arm: best, reason: "thompson", draw: Math.round(bestDraw * 1000) / 1000 };
};

/**
 * Version-freeze & Kill-and-Spawn evaluator:
 * - Freezes each arm for `freezeWindowPosts` (default 20) before inner-loop v2 promotion or retirement.
 * - Retires any eligible arm whose 95% credible interval sits ENTIRELY below the leader's ciLow.
 */
export const evaluateKillAndSpawn = (params: {
  readonly arms: ReadonlyArray<TwoLevelArmState>;
  readonly freezeWindowPosts?: number;
}): {
  readonly leaderArmId: string | null;
  readonly retireArmIds: ReadonlyArray<string>;
  readonly readyForInnerUpgradeIds: ReadonlyArray<string>;
  readonly intervals: Readonly<Record<string, BetaCredibleInterval>>;
} => {
  const freezeWindow = params.freezeWindowPosts ?? 20;
  const active = params.arms.filter((a) => a.status === "active");
  const intervals: Record<string, BetaCredibleInterval> = {};
  for (const arm of active) {
    intervals[arm.id] = computeBetaCredibleInterval95(arm.alpha, arm.beta);
  }
  const mature = active.filter((a) => a.windowPosts >= freezeWindow);
  const [leader] = [...(mature.length > 0 ? mature : active)].sort(
    (a, b) => (intervals[b.id]?.mean ?? 0) - (intervals[a.id]?.mean ?? 0),
  );
  if (leader === undefined) {
    return { leaderArmId: null, retireArmIds: [], readyForInnerUpgradeIds: [], intervals };
  }
  const leaderCiLow = intervals[leader.id]?.ciLow ?? 0;

  const retireArmIds = mature
    .filter((a) => a.id !== leader.id && (intervals[a.id]?.ciHigh ?? 1) < leaderCiLow)
    .map((a) => a.id);

  const readyForInnerUpgradeIds = mature
    .filter((a) => !retireArmIds.includes(a.id))
    .map((a) => a.id);

  return {
    leaderArmId: leader.id,
    retireArmIds,
    readyForInnerUpgradeIds,
    intervals,
  };
};

/** Day-one stage choice & counterfactual swap metadata logged on every run for Phase 2 contextual models. */
export interface StageChoiceLog {
  readonly workflowArmId: string;
  readonly stageChoices: Readonly<Record<string, string>>;
  readonly swapGroupId?: string;
  readonly variedStage?: string;
}

/** User-defined funnel step mapped to any custom metric key. */
export interface FunnelStepDefinition {
  readonly stageId: string;
  readonly metricKey: string;
  readonly label: string;
}

/** User-defined funnel specification built from custom metrics. */
export interface FunnelDefinition {
  readonly id: string;
  readonly name: string;
  readonly entryMetricKey: string;
  readonly steps: ReadonlyArray<FunnelStepDefinition>;
}

/** Shipped reusable example templates (users can copy, customize, or define their own). */
export const FUNNEL_TEMPLATES = {
  shortFormVideo: {
    id: "template-short-form-video",
    name: "Short-Form Video Funnel",
    entryMetricKey: "impressions",
    steps: [
      { stageId: "hook", metricKey: "held_3s", label: "3s Hold" },
      { stageId: "body", metricKey: "watched_full", label: "Watch | Hold" },
      { stageId: "cta", metricKey: "profile_clicks", label: "Click | Watch" },
    ],
  },
  editorialArticle: {
    id: "template-editorial-article",
    name: "Editorial Article Funnel",
    entryMetricKey: "page_views",
    steps: [
      { stageId: "headline", metricKey: "scroll_25pct", label: "Engaged Read" },
      { stageId: "body", metricKey: "scroll_75pct", label: "Deep Read | Engaged" },
      { stageId: "cta", metricKey: "signups", label: "Signup | Deep Read" },
    ],
  },
  lifecycleEmail: {
    id: "template-lifecycle-email",
    name: "Lifecycle Email Funnel",
    entryMetricKey: "delivered",
    steps: [
      { stageId: "subject", metricKey: "opened", label: "Open Rate" },
      { stageId: "body", metricKey: "clicked", label: "Click | Open" },
      { stageId: "landing", metricKey: "converted", label: "Convert | Click" },
    ],
  },
} satisfies Readonly<Record<string, FunnelDefinition>>;

export interface FunnelStepAttribution {
  readonly stageId: string;
  readonly metricKey: string;
  readonly label: string;
  readonly count: number;
  readonly conditionalRate: number;
}

export interface FunnelAttributionResult {
  readonly funnelId: string;
  readonly entryCount: number;
  readonly overallRate: number;
  readonly steps: ReadonlyArray<FunnelStepAttribution>;
  readonly bottleneckStageId: string | null;
}

const safeRatio = (num: number, den: number): number =>
  den > 0 ? Math.max(0, Math.min(1, Math.round((num / den) * 1000) / 1000)) : 0;

/**
 * Computes conditional stage attribution P(step[i] | step[i-1]) for ANY user-defined funnel
 * and custom metrics map so one stage is never blamed for another stage's losses.
 */
const safeCount = (v: number | undefined): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0;

export const computeFunnelAttribution = (
  funnel: FunnelDefinition,
  metrics: Readonly<Record<string, number>>,
): FunnelAttributionResult => {
  const entryCount = safeCount(metrics[funnel.entryMetricKey]);
  let prevCount = entryCount;
  const steps: Array<FunnelStepAttribution> = [];
  let bottleneckStageId: string | null = null;
  let worstRate = Infinity;

  for (const step of funnel.steps) {
    const count = safeCount(metrics[step.metricKey]);
    const conditionalRate = safeRatio(count, prevCount);
    steps.push({
      stageId: step.stageId,
      metricKey: step.metricKey,
      label: step.label,
      count,
      conditionalRate,
    });
    if (prevCount > 0 && conditionalRate < worstRate) {
      worstRate = conditionalRate;
      bottleneckStageId = step.stageId;
    }
    prevCount = count;
  }

  const finalCount = steps.at(-1)?.count ?? 0;
  const overallRate = safeRatio(finalCount, entryCount);

  return { funnelId: funnel.id, entryCount, overallRate, steps, bottleneckStageId };
};

/** Concise per-stage textual feedback fed directly into GEPA's reflection prompt. */
export const formatStageAttributionForGepa = (result: FunnelAttributionResult): string => {
  const summary = result.steps
    .map((s) => `${s.stageId}(${s.label})=${Math.round(s.conditionalRate * 100)}%`)
    .join(", ");
  return (
    `Bottleneck stage: ${result.bottleneckStageId ?? "none"}. ` +
    `Funnel: ${summary}. ` +
    `Focus mutations on ${result.bottleneckStageId ?? "the weakest stage"} and preserve stronger stages.`
  );
};
