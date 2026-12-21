import { describe, expect, it } from "vitest";
import {
  evaluateRewardFormula,
  sliceMetricsByLagWindow,
  type RunMetricObservation,
} from "./metrics";

describe("Flexible Lagged Run Metrics", () => {
  it("slices apples-to-apples lag windows and computes weighted Bandit rewards from generic sources", () => {
    const obs: ReadonlyArray<RunMetricObservation> = [
      {
        id: "m1",
        runId: "r1",
        factoryId: "example-video",
        armId: "arm-a",
        metricKey: "engagement.hold_3s_pct",
        value: 72,
        unit: "percent",
        source: "export",
        observedAt: "2026-12-21T12:00:00Z",
        lagHours: 24,
        tagsJson: '{"channel":"short-form"}',
      },
      {
        id: "m2",
        runId: "r1",
        factoryId: "example-video",
        armId: "arm-a",
        metricKey: "website.signup_rate",
        value: 0.12,
        unit: "ratio",
        source: "website",
        observedAt: "2026-12-27T12:00:00Z",
        lagHours: 168,
        tagsJson: "{}",
      },
    ];

    expect(sliceMetricsByLagWindow(obs, 20, 30)).toHaveLength(1);
    const score = evaluateRewardFormula({
      internalReward0to1: 0.9,
      internalWeight: 0.3,
      terms: [
        { metricKey: "engagement.hold_3s_pct", weight: 0.5, normalizeDivisor: 100 },
        { metricKey: "website.signup_rate", weight: 0.2, normalizeDivisor: 0.2 },
      ],
      observations: obs,
    });
    expect(score).toBeCloseTo(0.75, 2);
  });
});
