import { describe, expect, it } from "vitest";
import { type ArmObjectives, computeParetoFrontier, harvestGoldenFewShots } from "./gepa";

const arm = (armId: string, over: Partial<ArmObjectives> = {}): ArmObjectives => ({
  armId,
  status: "active",
  trials: 10,
  quality0to1: 0.9,
  humanAgreement0to1: 0.9,
  costMillicentsPerPass: 100,
  avgWorkMs: 1_000,
  ...over,
});
const frontier = (...arms: ReadonlyArray<ArmObjectives>) => computeParetoFrontier(arms).map(({ armId }) => armId);

describe("the arms worth improving", () => {
  it("keeps the good one and the cheap one, best quality first, and drops one that is worse at everything", () => {
    expect(
      frontier(
        arm("cheap", { quality0to1: 0.8, costMillicentsPerPass: 10 }),
        arm("good"),
        arm("worse", { quality0to1: 0.7, costMillicentsPerPass: 200 }),
      ),
    ).toEqual(["good", "cheap"]);
  });

  it("leaves out arms that no run uses, or that have no results", () => {
    const best = { quality0to1: 1 };
    expect(frontier(arm("active"), arm("retired", { ...best, status: "retired" }), arm("candidate", { ...best, status: "candidate" }), arm("new", { ...best, trials: 0 }))).toEqual(["active"]);
  });

  it("counts what nobody measured as the worst, and keeps arms that are equal", () => {
    expect(frontier(arm("measured"), arm("unmeasured", { humanAgreement0to1: 0 }))).toEqual(["measured"]);
    expect(frontier(arm("a", { avgWorkMs: Infinity }), arm("b", { avgWorkMs: Infinity }))).toEqual(["a", "b"]);
  });
});

describe("work that shows how it should be done", () => {
  it("takes what a person liked first, then the best scores, and nothing a person did not like", () => {
    const runs = [
      { id: "judge-only", score: 93, humanVerdict: null },
      { id: "disliked", score: 99, humanVerdict: "bad" },
      { id: "sent-back", score: 98, humanVerdict: "rewind" },
      { id: "liked", score: 70, humanVerdict: "good" },
      { id: "best", score: 95, humanVerdict: null },
      { id: "poor", score: 84, humanVerdict: null },
      { id: "unscored", score: null, humanVerdict: null },
    ];
    expect(harvestGoldenFewShots(runs, { minScore: 85, max: 2 }).map(({ id }) => id)).toEqual(["liked", "best"]);
    expect(harvestGoldenFewShots(runs, { minScore: 85, max: 9 }).map(({ id }) => id)).toEqual(["liked", "best", "judge-only"]);
  });
});
