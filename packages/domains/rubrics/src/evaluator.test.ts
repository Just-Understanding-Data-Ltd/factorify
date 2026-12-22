import { describe, expect, it } from "vitest";
import { computeJudgeAlignment } from "./evaluator";

describe("judge alignment", () => {
  it("says how often the judge agrees with people, corrected for chance", () => {
    const align = computeJudgeAlignment([
      { runId: "1", aiPass: true, humanPass: true },
      { runId: "2", aiPass: true, humanPass: true },
      { runId: "3", aiPass: false, humanPass: false },
      { runId: "4", aiPass: true, humanPass: false },
    ]);
    expect(align.agreementRate).toBe(0.75);
    expect(align.falsePositiveRate).toBe(0.5);
    expect(align.cohensKappa).toBeGreaterThan(0.4);
  });
});
