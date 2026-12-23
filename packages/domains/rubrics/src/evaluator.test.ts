import { describe, expect, it } from "vitest";
import { computeJudgeAlignment } from "./evaluator";

describe("judge alignment", () => {
  it("says how often the judge agrees with people, corrected for chance, and which way it errs", () => {
    const judged = (runs: number, aiPass: boolean, humanPass: boolean) => Array.from({ length: runs }, () => ({ runId: "r", aiPass, humanPass }));
    const align = computeJudgeAlignment([...judged(3, true, true), ...judged(2, false, false), ...judged(1, true, false), ...judged(2, false, true)]);
    // It passed 1 of the 3 that people turned down, and failed 2 of the 5 that they passed.
    expect(align).toEqual({ totalPairs: 8, agreementRate: 0.625, falsePositiveRate: 0.333, falseNegativeRate: 0.4, cohensKappa: 0.25 });
  });
});
