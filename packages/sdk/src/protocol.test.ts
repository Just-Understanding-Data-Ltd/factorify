import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { OpenRunSchema, passesByRule, turnedDown } from "./protocol";

it("reads a run that an older control plane gives, which does not say which arm it is", () => {
  const older = { workflow: { name: "article", version: 1 }, title: "Tides", input: {}, arm: { tone: "dry" }, passMark: 80, finished: [] };
  expect(Schema.decodeUnknownSync(OpenRunSchema)(older)).toEqual(older);
});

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

  it("holds nothing when a person looks at the work afterwards, whatever it scored", () => {
    const after = { ...rule, approvalMode: "review_after" };
    expect([undefined, scored(100), scored(3, 2)].map((verdict) => passesByRule(after, verdict))).toEqual([true, true, true]);
  });
});

describe("work that its last verdict turned down", () => {
  const verdict = { name: "check", score: 40, blockers: 1, approvedSince: false };
  const ends = (approvalMode: string, last?: typeof verdict) => turnedDown({ approvalMode, passMark: 80 }, last)?.signature;

  it("fails the run, unless somebody or the factory's rule approved it since", () => {
    for (const approvalMode of ["needs_human_approve", "auto_approve"]) {
      expect([ends(approvalMode, verdict), ends(approvalMode, { ...verdict, approvedSince: true }), ends(approvalMode)]).toEqual(["below_pass_mark", undefined, undefined]);
    }
  });

  it("fails nothing when a person looks at the work afterwards", () => {
    expect(ends("review_after", verdict)).toBeUndefined();
  });
});
