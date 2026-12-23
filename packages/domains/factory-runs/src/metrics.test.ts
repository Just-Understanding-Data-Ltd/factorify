import type { RewardFormula, RewardTerm } from "@factorify/sdk/factory-settings";
import { describe, expect, it } from "vitest";
import { type Measurement, rewardOf, strictRewardOf } from "./metrics";

const ENDED = "2026-06-01T12:00:00.000Z";
const measured = (metric_key: string, value: number, over: Partial<Measurement> = {}): Measurement => ({
  metric_key,
  value,
  unit: "ratio",
  observed_at: ENDED,
  lag_hours: null,
  ...over,
});
const reward = (formula: RewardFormula | undefined, score: number | null, ...metrics: ReadonlyArray<Measurement>) => rewardOf(formula, { score, metrics, endedAt: ENDED, replacedAt: null });
/** What one metric earns when nothing else counts. */
const alone = (term: Omit<RewardTerm, "metric" | "weight">, ...metrics: ReadonlyArray<Measurement>) =>
  reward({ scoreWeight: 0, metrics: [{ metric: "m", weight: 1, ...term }] }, null, ...metrics);

describe("what a run that passed earns its arm", () => {
  it("is its score, or everything when nothing scored it, without a formula", () => {
    expect([90, 0, 140, -5, null].map((score) => reward(undefined, score, measured("views", 3)))).toEqual([0.9, 0, 1, 0, 1]);
  });

  it("is the weighted mean of the score and the metrics that are in", () => {
    const formula: RewardFormula = { scoreWeight: 1, metrics: [{ metric: "hold", weight: 2 }, { metric: "signups", weight: 1, fullMarkAt: 10 }] };
    expect(reward(formula, 80)).toBeCloseTo(0.8);
    expect(reward(formula, 80, measured("hold", 0.5))).toBeCloseTo((0.8 + 2 * 0.5) / 3);
    expect(reward(formula, 80, measured("hold", 0.5), measured("signups", 4), measured("other", 1))).toBeCloseTo((0.8 + 1 + 0.4) / 4);
    // Nobody scored it, so the score is as unknown as a metric that is not in.
    expect(reward(formula, null, measured("hold", 0.5))).toBeCloseTo(0.5);
    // Nothing the formula counts is known: as without one.
    expect(reward(formula, null)).toBe(1);
    expect(reward({ ...formula, scoreWeight: 0 }, 80)).toBeCloseTo(0.8);
  });

  it("gives a part of the full mark, or everything from a hit on", () => {
    expect(alone({}, measured("m", 0.4))).toBeCloseTo(0.4);
    expect(alone({}, measured("m", 40, { unit: "percent" }))).toBeCloseTo(0.4);
    expect(alone({ fullMarkAt: 50 }, measured("m", 40, { unit: "percent" }))).toBeCloseTo(0.8);
    expect([-3, 700].map((value) => alone({ fullMarkAt: 50 }, measured("m", value)))).toEqual([0, 1]);
    expect([99, 100, 101].map((value) => alone({ hitAt: 100 }, measured("m", value)))).toEqual([0, 1, 1]);
  });

  it("goes by the latest measurement, whatever way its time is written, and by the one recorded last of two at once", () => {
    const late = measured("m", 0.2, { observed_at: "2026-06-03T01:00:00+02:00" });
    const early = measured("m", 0.9, { observed_at: "2026-06-02T22:30:00Z" });
    expect(alone({}, late, early)).toBeCloseTo(0.2);
    expect(alone({}, early, late)).toBeCloseTo(0.2);
    expect(alone({}, late, { ...late, value: 0.3 })).toBeCloseTo(0.3);
    expect(alone({}, early, measured("m", 0.1, { observed_at: "some day" }))).toBeCloseTo(0.9);
  });

  it("leaves out what was measured before the work was replaced", () => {
    const after = (term: Omit<RewardTerm, "metric" | "weight">, ...metrics: ReadonlyArray<Measurement>) =>
      rewardOf({ scoreWeight: 0, metrics: [{ metric: "m", weight: 1, ...term }] }, { score: 90, metrics, endedAt: ENDED, replacedAt: "2026-06-01T10:00:00.000Z" });
    const old = measured("m", 0.2, { observed_at: "2026-06-01T11:59:59+02:00", lag_hours: 24 });
    expect(after({}, old)).toBeCloseTo(0.9);
    expect(after({ afterHours: { from: 24, to: 48 } }, old)).toBeCloseTo(0.9);
    expect(after({}, old, measured("m", 0.4, { observed_at: "2026-06-01T10:00:00Z" }))).toBeCloseTo(0.4);
    // Nothing says that it is older.
    expect(after({}, measured("m", 0.3, { observed_at: "some day" }))).toBeCloseTo(0.3);
  });

  it("counts only what was measured in the hours asked for", () => {
    const window = { afterHours: { from: 24, to: 48 } };
    const day = measured("m", 0.3, { lag_hours: 24 });
    const week = measured("m", 0.8, { lag_hours: 168, observed_at: "2026-06-08T12:00:00.000Z" });
    expect(alone(window, day, week)).toBeCloseTo(0.3);
    expect(alone(window, week)).toBe(1);
    // Without a lag of its own, the time since the run passed.
    expect(alone(window, measured("m", 0.6, { observed_at: "2026-06-03T12:00:00.000Z" }), measured("m", 0.7))).toBeCloseTo(0.6);
    expect(alone(window, measured("m", 0.6, { observed_at: "some day" }))).toBe(1);
    // One metric may count at two ages.
    const both: RewardFormula = { scoreWeight: 0, metrics: [{ metric: "m", weight: 1, ...window }, { metric: "m", weight: 1, afterHours: { from: 160, to: 200 } }] };
    expect(reward(both, null, day, week)).toBeCloseTo(0.55);
  });

  // @spec INV-WF-045
  it("never takes a number that is not finite", () => {
    const formula: RewardFormula = { scoreWeight: 1, metrics: [{ metric: "m", weight: 1 }] };
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      expect(reward(formula, 60, measured("m", value))).toBeCloseTo(0.6);
      expect(reward(formula, 60, measured("m", 0.2), measured("m", value))).toBeCloseTo(0.4);
    }
    expect(reward(formula, Number.NaN, measured("m", 0.2))).toBeCloseTo(0.2);
    expect(reward(undefined, Number.NaN)).toBe(1);
  });
});

describe("strict reward (all formula inputs required)", () => {
  const strict = (formula: RewardFormula | undefined, score: number | null, ...metrics: ReadonlyArray<Measurement>) =>
    strictRewardOf(formula, { score, metrics, endedAt: ENDED, replacedAt: null });

  it("returns undefined without a formula or when any metric is missing", () => {
    const formula: RewardFormula = { scoreWeight: 1, metrics: [{ metric: "hold", weight: 2 }, { metric: "signups", weight: 1, fullMarkAt: 10 }] };
    expect(strict(undefined, 80, measured("hold", 0.5))).toBeUndefined();
    expect(strict(formula, 80)).toBeUndefined();
    expect(strict(formula, 80, measured("hold", 0.5))).toBeUndefined();
    expect(strict(formula, 80, measured("hold", 0.5), measured("signups", 4))).toBeCloseTo((0.8 + 1 + 0.4) / 4);
  });

  it("requires a finite score when scoreWeight > 0, and ignores a missing score when scoreWeight is 0", () => {
    const withScore: RewardFormula = { scoreWeight: 1, metrics: [{ metric: "hold", weight: 1 }] };
    const metricsOnly: RewardFormula = { scoreWeight: 0, metrics: [{ metric: "hold", weight: 1 }] };
    expect(strict(withScore, null, measured("hold", 0.5))).toBeUndefined();
    expect(strict(withScore, Number.NaN, measured("hold", 0.5))).toBeUndefined();
    expect(strict(withScore, Infinity, measured("hold", 0.5))).toBeUndefined();
    expect(strict(metricsOnly, null, measured("hold", 0.5))).toBeCloseTo(0.5);
  });

  it("respects afterHours, lagHours, replaced work, and finite checks", () => {
    const windowed: RewardFormula = {
      scoreWeight: 0,
      metrics: [{ metric: "m", weight: 1, afterHours: { from: 24, to: 48 } }],
    };
    expect(strict(windowed, null, measured("m", 0.8, { lag_hours: 12 }))).toBeUndefined();
    expect(strict(windowed, null, measured("m", 0.8, { lag_hours: 36 }))).toBeCloseTo(0.8);
    expect(strict(windowed, null, measured("m", Number.NaN, { lag_hours: 36 }))).toBeUndefined();
    expect(
      strictRewardOf(windowed, {
        score: 90,
        metrics: [measured("m", 0.8, { observed_at: "2026-06-01T09:00:00.000Z", lag_hours: 36 })],
        endedAt: ENDED,
        replacedAt: "2026-06-01T10:00:00.000Z",
      }),
    ).toBeUndefined();
  });
});
