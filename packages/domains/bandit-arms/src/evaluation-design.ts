import { argMax, makePrng, round3, sampleBeta } from "./sampling";

export type ArmRole = "baseline" | "mipro" | "gepa" | "explore";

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
    mean: round3(mean),
    ciLow: Math.max(0, round3(mean - halfWidth)),
    ciHigh: Math.min(1, round3(mean + halfWidth)),
  };
};

/** Thompson sampling in which an arm below its minimum share of posts (10%) goes first, so none starves early. */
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
  return { arm: best, reason: "thompson", draw: round3(bestDraw) };
};

/**
 * Which arms to retire and which are ready for a new version. An arm is left alone for its first
 * `freezeWindowPosts` posts; after that it is retired when its whole 95% interval is below the leader's.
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

export interface FunnelStepDefinition {
  readonly stageId: string;
  readonly metricKey: string;
  readonly label: string;
}

/** A funnel over a factory's own metrics. */
export interface FunnelDefinition {
  readonly id: string;
  readonly name: string;
  readonly entryMetricKey: string;
  readonly steps: ReadonlyArray<FunnelStepDefinition>;
}

/** Examples to copy. */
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
  den > 0 ? Math.max(0, Math.min(1, round3(num / den))) : 0;

const safeCount = (v: number | undefined): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0;

/** Rates each step against the step before it, so one stage is never blamed for another's losses. */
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

/** The funnel as text for GEPA's reflection prompt. */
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
