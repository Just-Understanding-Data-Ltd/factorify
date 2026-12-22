import { describe, expect, it } from "vitest";
import { computeJudgeAlignment, evaluateRubric } from "./evaluator";

describe("rubric scoring", () => {
  it("weights criteria, enforces hard blockers, and computes Cohen's kappa alignment", () => {
    const criteria = [
      { id: "accuracy", label: "Math accuracy", description: "Correct answer", evaluator: "llm-judge" as const, scale: "binary" as const, weight: 2, hardBlocker: true },
      { id: "visuals", label: "Visual clarity", description: "Clean board", evaluator: "vision-judge" as const, scale: "0-10" as const, weight: 3 },
    ];
    const pass = evaluateRubric(criteria, [
      { criterionId: "accuracy", rawScore: 1, passed: true, evidence: "Verified" },
      { criterionId: "visuals", rawScore: 9, passed: true, evidence: "Crisp" },
    ], 85);
    expect(pass.passed).toBe(true);
    expect(pass.overallScore0to100).toBe(94);

    const blocked = evaluateRubric(criteria, [
      { criterionId: "accuracy", rawScore: 0, passed: false, evidence: "Wrong sum" },
      { criterionId: "visuals", rawScore: 10, passed: true, evidence: "Pretty" },
    ], 60);
    expect(blocked.passed).toBe(false);
    expect(blocked.blockerIds).toEqual(["accuracy"]);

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
