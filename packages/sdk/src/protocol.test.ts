import { describe, expect, it } from "vitest";
import { passesByRule } from "./protocol";

const scored = (score: number, blockers = 0) => ({ score, blockers });

describe("the factory's rule for a review", () => {
  const rule = { approvalMode: "auto_approve", autoApproveMinScore: 90, passMark: 80 };

  it("passes work that reaches the factory's own minimum with no hard blocker", () => {
    expect([scored(90), scored(89), scored(95, 1)].map((verdict) => passesByRule(rule, verdict))).toEqual([true, false, false]);
  });

  it("goes by the pass mark when the factory names no minimum", () => {
    const lenient = { ...rule, autoApproveMinScore: null };
    expect([scored(80), scored(79)].map((verdict) => passesByRule(lenient, verdict))).toEqual([true, false]);
  });

  it("passes work that nothing scored, unless the factory names a score to reach", () => {
    expect(passesByRule({ approvalMode: "auto_approve", passMark: 80 }, undefined)).toBe(true);
    expect(passesByRule(rule, undefined)).toBe(false);
  });

  it("leaves every review to a person when the factory says so, or says nothing", () => {
    for (const approvalMode of ["needs_human_approve", null, undefined]) {
      expect(passesByRule({ ...rule, approvalMode }, scored(100))).toBe(false);
    }
  });
});
