import { describe, expect, it } from "vitest";
import { evaluateApprovalGate, type ApprovalGateConfig } from "./approval-gate";

const auto = (autoApproveIf: ApprovalGateConfig["autoApproveIf"], score: number | undefined, blockerCount = 0) =>
  evaluateApprovalGate({ mode: "auto_approve", ...(autoApproveIf ? { autoApproveIf } : {}) }, { rubricScore0to100: score, blockerCount }).action;

describe("the factory's approval rule", () => {
  it("passes work that reaches the score with no blockers, and asks a person about the rest", () => {
    const rule = { minRubricScore: 85, maxBlockers: 0 };
    expect(auto(rule, 91)).toBe("auto_approved");
    expect(auto(rule, 78)).toBe("needs_human_approve");
    expect(auto(rule, 91, 1)).toBe("needs_human_approve");
  });

  it("always asks a person when the factory's reviews are a person's", () => {
    expect(evaluateApprovalGate({ mode: "needs_human_approve" }, { rubricScore0to100: 100, blockerCount: 0 }).action).toBe("needs_human_approve");
  });

  it("passes unscored work unless the rule names a score to reach", () => {
    expect(auto({ maxBlockers: 0 }, undefined)).toBe("auto_approved");
    expect(auto({ minRubricScore: 80 }, undefined)).toBe("needs_human_approve");
  });
});
