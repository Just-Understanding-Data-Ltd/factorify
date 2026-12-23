/** Chance that comes out the same each time for the same seed. */

const mixed = (seed: number): number => {
  let mix = seed;
  mix = Math.imul(mix ^ (mix >>> 15), mix | 1);
  mix ^= mix + Math.imul(mix ^ (mix >>> 7), mix | 61);
  return (mix ^ (mix >>> 14)) >>> 0;
};

/** A short text that differs when any of the texts does. */
export const digest = (...texts: ReadonlyArray<string>): string => {
  let sum = 2_166_136_261;
  for (const code of texts.join("|")) sum = Math.imul(sum ^ (code.codePointAt(0) ?? 0), 16_777_619);
  return mixed(sum).toString(36);
};

export const makeDice = (seed: number) => {
  let state = Math.imul(seed, 2_654_435_761) >>> 0;
  /** A whole number from 0 up to but not including `end`. */
  const below = (end: number): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    return Math.floor((mixed(state) / 2 ** 32) * end);
  };
  return {
    below,
    chance: (part: number): boolean => below(1_000_000) < part * 1_000_000,
    pick: <const A>(from: readonly [A, ...ReadonlyArray<A>]): A => from[below(from.length)] ?? from[0],
  };
};
export type Dice = ReturnType<typeof makeDice>;
