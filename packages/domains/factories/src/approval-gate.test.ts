import { describe, expect, it } from "vitest";
import { evaluateApprovalGate } from "./approval-gate";

describe("the factory's approval rule", () => {
  it("evaluates auto_approve vs needs_human_approve deterministically", () => {
    const autoPass = evaluateApprovalGate(
      {
        mode: "auto_approve",
        autoApproveIf: { minRubricScore: 85, maxBlockers: 0, requireDeterministicPass: true },
        fallbackOnConditionFail: "needs_human_approve",
      },
      { rubricScore0to100: 91, blockerCount: 0, deterministicPassed: true },
    );
    expect(autoPass.action).toBe("auto_approved");

    const fallbackHuman = evaluateApprovalGate(
      {
        mode: "auto_approve",
        autoApproveIf: { minRubricScore: 85, maxBlockers: 0, requireDeterministicPass: true },
        fallbackOnConditionFail: "needs_human_approve",
      },
      { rubricScore0to100: 78, blockerCount: 1, deterministicPassed: true },
    );
    expect(fallbackHuman.action).toBe("needs_human_approve");
  });
});
