export type BanditPolicyKind = "thompson" | "ucb1" | "epsilon-greedy" | "fixed";

export interface BanditArmStats {
  readonly id: string;
  readonly slug: string;
  readonly status: "active" | "paused" | "retired";
  readonly trials: number;
  readonly successes: number;
  readonly rewardSum: number;
  readonly totalCostUsd: number;
}

export interface RewardInput {
  readonly rubricScore0to100: number;
  readonly passed: boolean;
  readonly humanVerdict?: "good" | "bad" | "needs-edit" | null;
  readonly cashUsd: number;
  readonly costPenaltyPerUsd?: number;
  readonly externalScore0to1?: number | null;
}

export interface ArmSelection {
  readonly armId: string;
  readonly armSlug: string;
  readonly policy: BanditPolicyKind;
  readonly explored: boolean;
  readonly score: number;
  readonly candidateIds: ReadonlyArray<string>;
}

export const computeCompositeReward = (input: RewardInput): number => {
  const penalty = input.costPenaltyPerUsd ?? 0.05;
  let base = (input.rubricScore0to100 / 100) * (input.passed ? 1 : 0.6);
  if (input.humanVerdict === "good") {
    base = Math.max(base, 0.92);
  } else if (input.humanVerdict === "bad") {
    base = Math.min(base, 0.15);
  } else if (input.humanVerdict === "needs-edit") {
    base = Math.min(base, 0.55);
  }
  if (
    input.externalScore0to1 !== undefined &&
    input.externalScore0to1 !== null
  ) {
    base = base * 0.4 + Math.max(0, Math.min(1, input.externalScore0to1)) * 0.6;
  }
  return Math.max(0, Math.min(1, Math.round((base - penalty * input.cashUsd) * 1000) / 1000));
};

// Deterministic Mulberry32 PRNG for reproducible tests & audits
export const makePrng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

// Marsaglia & Tsang gamma sampler -> Beta(alpha, beta) for Thompson Sampling
const sampleNormal = (rng: () => number): number => {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
};

const sampleGamma = (shape: number, rng: () => number): number => {
  if (shape < 1) {
    return sampleGamma(shape + 1, rng) * Math.pow(Math.max(1e-12, rng()), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let iter = 0; iter < 100; iter++) {
    const x = sampleNormal(rng);
    const v = Math.pow(1 + c * x, 3);
    if (v <= 0) continue;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(Math.max(1e-12, u)) < 0.5 * x * x + d * (1 - v + Math.log(v))) {
      return d * v;
    }
  }
  return d;
};

export const sampleBeta = (
  alpha: number,
  beta: number,
  rng: () => number,
): number => {
  const x = sampleGamma(Math.max(0.1, alpha), rng);
  const y = sampleGamma(Math.max(0.1, beta), rng);
  return x + y > 0 ? x / (x + y) : 0.5;
};

const meanReward = (arm: BanditArmStats): number =>
  arm.trials > 0 ? arm.rewardSum / arm.trials : 0.5;

/** The highest-scoring item, scoring each item once in order; the earliest wins ties. */
export const argMax = <T>(
  first: T,
  rest: ReadonlyArray<T>,
  score: (item: T) => number,
): { readonly best: T; readonly bestScore: number } => {
  let best = first;
  let bestScore = -Infinity;
  for (const item of [first, ...rest]) {
    const itemScore = score(item);
    if (itemScore > bestScore) {
      bestScore = itemScore;
      best = item;
    }
  }
  return { best, bestScore };
};

export const selectBanditArm = (params: {
  readonly arms: ReadonlyArray<BanditArmStats>;
  readonly policy: BanditPolicyKind;
  readonly minExplorationPct?: number;
  readonly sampleFloor?: number;
  readonly seed?: number;
}): ArmSelection | null => {
  const active = params.arms.filter((a) => a.status === "active");
  const [firstActive, ...restActive] = active;
  if (firstActive === undefined) return null;

  const rng = makePrng(params.seed ?? Date.now());
  const sampleFloor = Math.max(1, params.sampleFloor ?? 3);
  const explorationRate = Math.max(0, Math.min(1, (params.minExplorationPct ?? 15) / 100));
  const candidateIds = active.map((a) => a.id);

  // 1. Sample floor: every active arm gets at least `sampleFloor` trials first
  const [pick] = active
    .filter((a) => a.trials < sampleFloor)
    .sort((a, b) => a.trials - b.trials);
  if (pick !== undefined) {
    return {
      armId: pick.id,
      armSlug: pick.slug,
      policy: params.policy,
      explored: true,
      score: 1,
      candidateIds,
    };
  }

  // 2. Fixed split: round-robin least-trialed arm
  if (params.policy === "fixed") {
    const [leastTrialed = firstActive] = [...active].sort(
      (a, b) => a.trials - b.trials,
    );
    return {
      armId: leastTrialed.id,
      armSlug: leastTrialed.slug,
      policy: "fixed",
      explored: false,
      score: meanReward(leastTrialed),
      candidateIds,
    };
  }

  // 3. Explicit exploration floor
  if (rng() < explorationRate) {
    const explore = active[Math.floor(rng() * active.length)] ?? firstActive;
    return {
      armId: explore.id,
      armSlug: explore.slug,
      policy: params.policy,
      explored: true,
      score: meanReward(explore),
      candidateIds,
    };
  }

  const totalTrials = active.reduce((acc, a) => acc + a.trials, 0);

  if (params.policy === "ucb1") {
    const { best, bestScore } = argMax(firstActive, restActive, (a) => {
      const bonus = Math.sqrt((2 * Math.log(Math.max(1, totalTrials))) / Math.max(1, a.trials));
      return meanReward(a) + bonus;
    });
    return {
      armId: best.id,
      armSlug: best.slug,
      policy: "ucb1",
      explored: false,
      score: Math.round(bestScore * 1000) / 1000,
      candidateIds,
    };
  }

  if (params.policy === "epsilon-greedy") {
    const { best, bestScore } = argMax(firstActive, restActive, meanReward);
    return {
      armId: best.id,
      armSlug: best.slug,
      policy: "epsilon-greedy",
      explored: false,
      score: Math.round(bestScore * 1000) / 1000,
      candidateIds,
    };
  }

  // Default: Beta Thompson Sampling using fractional rewardSum + (trials - rewardSum)
  const { best, bestScore: bestSample } = argMax(firstActive, restActive, (a) => {
    const alpha = 1 + Math.max(0, a.rewardSum);
    const beta = 1 + Math.max(0, a.trials - a.rewardSum);
    return sampleBeta(alpha, beta, rng);
  });
  return {
    armId: best.id,
    armSlug: best.slug,
    policy: "thompson",
    explored: false,
    score: Math.round(bestSample * 1000) / 1000,
    candidateIds,
  };
};
