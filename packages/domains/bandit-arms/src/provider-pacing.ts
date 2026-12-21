import type { TwoLevelArmState } from "./evaluation-design";

export interface ProviderQuotaSnapshot {
  readonly providerId: string;
  /** Remaining weekly subscription quota percentage (0..100). */
  readonly weeklyRemainingPct: number;
  /** Optional short-window (e.g. 5-hour) remaining percentage (0..100). */
  readonly windowRemainingPct?: number;
  /** ISO-8601 timestamp when the weekly quota resets. */
  readonly weeklyResetAt: string;
  /** Minimum reserve floor % below which the provider is paused (default 5). */
  readonly reserveFloorPct?: number;
}

export interface ProviderPacingConfig {
  readonly enabled: boolean;
  readonly reserveFloorPct: number;
  readonly maxBoostMultiplier: number;
  readonly minThrottleMultiplier: number;
}

export interface ProviderPacingWeight {
  readonly providerId: string;
  readonly weeklyRemainingPct: number;
  readonly expectedRemainingPct: number;
  readonly pacingMultiplier: number;
  readonly status: "paused_floor" | "boost_underutilized" | "on_pace" | "throttle_burning_fast";
  readonly reason: string;
}

export interface PacedBanditSelection {
  readonly arm: TwoLevelArmState;
  readonly providerId: string | null;
  readonly baseDraw: number;
  readonly pacingMultiplier: number;
  readonly effectiveScore: number;
  readonly reason: string;
  readonly providerWeights: ReadonlyArray<ProviderPacingWeight>;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

const extractProviderFromArm = (arm: TwoLevelArmState): string | null => {
  const candidates = [arm.slug, arm.id];
  for (const raw of candidates) {
    const lower = raw.toLowerCase();
    // Short or common names must be a whole word: 'pi' is inside 'topic', 'pipeline', 'api'.
    const words = new Set(lower.split(/[^a-z0-9]+/));
    if (lower.includes("claude")) return "claude";
    if (lower.includes("codex") || lower.includes("openai") || lower.includes("gpt")) return "codex";
    if (lower.includes("gemini")) return "gemini";
    if (words.has("pi")) return "pi";
    if (lower.includes("qwen") || words.has("local")) return "local";
  }
  return null;
};

/** A weekly reset time that has passed moves on by whole weeks to the next one after now. */
export const nextWeeklyResetMs = (resetMs: number, nowMs: number): number =>
  Number.isFinite(resetMs) && resetMs <= nowMs ? resetMs + (Math.floor((nowMs - resetMs) / WEEK_MS) + 1) * WEEK_MS : resetMs;

/**
 * Computes how aggressively to route traffic toward a provider so weekly subscription
 * usage is squeezed efficiently without breaching the reserve floor before reset.
 */
export const computeProviderPacingWeight = (
  quota: ProviderQuotaSnapshot,
  cfg: ProviderPacingConfig,
  nowMs: number = Date.now(),
): ProviderPacingWeight => {
  const floor = quota.reserveFloorPct ?? cfg.reserveFloorPct;
  const remaining = clamp(quota.weeklyRemainingPct, 0, 100);
  const windowRem = quota.windowRemainingPct !== undefined ? clamp(quota.windowRemainingPct, 0, 100) : 100;

  const resetMs = nextWeeklyResetMs(Date.parse(quota.weeklyResetAt), nowMs);
  const timeLeftMs = Number.isFinite(resetMs) ? clamp(resetMs - nowMs, 0, WEEK_MS) : WEEK_MS / 2;
  const expectedRemainingPct = Number(((timeLeftMs / WEEK_MS) * 100).toFixed(1));

  if (remaining <= floor || windowRem <= floor) {
    return {
      providerId: quota.providerId,
      weeklyRemainingPct: remaining,
      expectedRemainingPct,
      pacingMultiplier: 0,
      status: "paused_floor",
      reason: `At or below ${floor}% reserve floor (weekly=${remaining}%, window=${windowRem}%)`,
    };
  }

  // Ratio > 1 means surplus weekly quota left (under-utilized -> boost).
  // Ratio < 1 means burning faster than calendar pace (over-utilized -> throttle).
  const usableExpected = Math.max(5, expectedRemainingPct - floor);
  const usableRemaining = Math.max(0.1, remaining - floor);
  const rawRatio = usableRemaining / usableExpected;
  const multiplier = Number(
    clamp(rawRatio, cfg.minThrottleMultiplier, cfg.maxBoostMultiplier).toFixed(3),
  );

  if (multiplier >= 1.15) {
    return {
      providerId: quota.providerId,
      weeklyRemainingPct: remaining,
      expectedRemainingPct,
      pacingMultiplier: multiplier,
      status: "boost_underutilized",
      reason: `Surplus weekly quota (${remaining}% left vs ${expectedRemainingPct}% expected); boosting ${multiplier}x`,
    };
  }
  if (multiplier <= 0.85) {
    return {
      providerId: quota.providerId,
      weeklyRemainingPct: remaining,
      expectedRemainingPct,
      pacingMultiplier: multiplier,
      status: "throttle_burning_fast",
      reason: `Burning ahead of pace (${remaining}% left vs ${expectedRemainingPct}% expected); throttling ${multiplier}x`,
    };
  }
  return {
    providerId: quota.providerId,
    weeklyRemainingPct: remaining,
    expectedRemainingPct,
    pacingMultiplier: multiplier,
    status: "on_pace",
    reason: `On weekly pace (${remaining}% left vs ${expectedRemainingPct}% expected)`,
  };
};

const seededUnit = (seed: number, idx: number): number => {
  const x = Math.sin(seed * 9301 + idx * 49297 + 233280) * 10_000;
  return x - Math.floor(x);
};

const sampleBetaApprox = (alpha: number, beta: number, seed: number, idx: number): number => {
  const mean = alpha / (alpha + beta);
  const variance = (alpha * beta) / ((alpha + beta) ** 2 * (alpha + beta + 1));
  const std = Math.sqrt(Math.max(1e-6, variance));
  const u1 = Math.max(1e-6, seededUnit(seed, idx * 2 + 1));
  const u2 = seededUnit(seed, idx * 2 + 2);
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return clamp(mean + z * std, 0.001, 0.999);
};

/**
 * Selects a coding-model / workflow bandit arm using Thompson sampling modulated
 * by opt-in provider weekly quota pacing.
 */
export const selectArmWithProviderPacing = (params: {
  readonly arms: ReadonlyArray<TwoLevelArmState>;
  readonly quotas: ReadonlyArray<ProviderQuotaSnapshot>;
  readonly config: ProviderPacingConfig;
  readonly seed?: number;
  readonly nowMs?: number;
}): PacedBanditSelection | null => {
  const eligible = params.arms.filter((a) => a.status === "active");
  if (eligible.length === 0) return null;

  const nowMs = params.nowMs ?? Date.now();
  const seed = params.seed ?? (nowMs % 100_000);
  const weights = params.quotas.map((q) => computeProviderPacingWeight(q, params.config, nowMs));
  const weightByProvider = new Map(weights.map((w) => [w.providerId.toLowerCase(), w]));

  let best: PacedBanditSelection | null = null;
  for (const [i, arm] of eligible.entries()) {
    const providerId = extractProviderFromArm(arm);
    const baseDraw = sampleBetaApprox(arm.alpha, arm.beta, seed, i);
    const pw = providerId ? weightByProvider.get(providerId) : undefined;
    // A provider at its reserve floor is not a candidate at all; a zero score could still win.
    if (params.config.enabled && pw?.status === "paused_floor") continue;
    const pacingMultiplier = params.config.enabled && pw ? pw.pacingMultiplier : 1;
    const effectiveScore = Number((baseDraw * pacingMultiplier).toFixed(4));
    const reason =
      params.config.enabled && pw
        ? `${pw.status} (${pw.reason})`
        : "thompson-sampling (provider pacing off or untracked)";

    if (!best || effectiveScore > best.effectiveScore) {
      best = {
        arm,
        providerId,
        baseDraw: Number(baseDraw.toFixed(4)),
        pacingMultiplier,
        effectiveScore,
        reason,
        providerWeights: weights,
      };
    }
  }
  return best;
};
