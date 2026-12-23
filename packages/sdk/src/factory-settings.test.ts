import { Result } from "effect";
import { describe, expect, it } from "vitest";
import { type LearnFrom, measuredLearning, type RewardFormula } from "./factory-settings";

const formula: RewardFormula = { scoreWeight: 0, metrics: [{ metric: "views", weight: 1, fullMarkAt: 1_000 }] };
const learning = (reward: RewardFormula | undefined, learnFrom?: LearnFrom) => measuredLearning({ agents: ["writer"], ...(learnFrom ? { learnFrom } : {}) }, reward);

describe("how proposals learn from a factory's reward", () => {
  it("is not at all, unless the factory asks for it", () => {
    expect(learning(formula)).toEqual(Result.succeed(undefined));
  });

  it("fills in what the factory leaves out", () => {
    expect(learning(formula, { by: "reward" })).toEqual(Result.succeed({ formula, minRuns: 20, worst: 0.25, best: 0.25 }));
    expect(learning(formula, { by: "reward", minRuns: 4, best: 0.5 })).toEqual(Result.succeed({ formula, minRuns: 4, worst: 0.25, best: 0.5 }));
  });

  it("cannot be done with a reward that no metric counts for", () => {
    const why = Result.fail("sets improve.learnFrom, but its reward has no metrics");
    expect(learning(undefined, { by: "reward" })).toEqual(why);
    expect(learning({ scoreWeight: 1, metrics: [] }, { by: "reward" })).toEqual(why);
  });
});
