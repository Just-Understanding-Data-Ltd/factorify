import { describe, expect, it } from "vitest";
import { addOutcomes } from "./run-outcomes";

describe("outcomes added up", () => {
  it("average the scores by how many there were, and keep the lowest and the highest", () => {
    const total = addOutcomes([
      { passed: 2, failed: 1, scores: { count: 1, average: 60, lowest: 60, highest: 60 } },
      { passed: 0, failed: 4, scores: null },
      { passed: 1, failed: 0, scores: { count: 3, average: 90, lowest: 84, highest: 96 } },
    ]);
    expect(total).toEqual({ passed: 3, failed: 5, scores: { count: 4, average: 82.5, lowest: 60, highest: 96 } });
  });

  it("are zeros and no score for none", () => {
    expect(addOutcomes([])).toEqual({ passed: 0, failed: 0, scores: null });
  });
});
