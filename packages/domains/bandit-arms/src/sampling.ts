/** A seeded random source (Mulberry32), so the same draw can be made again. */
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

const sampleNormal = (rng: () => number): number => {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
};

/** Marsaglia and Tsang's method. */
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

/** To three decimals, as rates and draws are shown. */
export const round3 = (value: number): number => Math.round(value * 1000) / 1000;
