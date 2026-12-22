import { describe, expect, it } from "vitest";
import { HUMAN_APPROVAL_SIGNAL, humanApprovalSignalName, isHumanApprovalSignal, parseHumanApprovalSignalPayload } from "./human-approval";

describe("human approval signals", () => {
  it("names a gate's own signal and reads a decision however a reviewer words it", () => {
    expect(humanApprovalSignalName()).toBe(HUMAN_APPROVAL_SIGNAL);
    expect(humanApprovalSignalName("final_gate")).toBe("human_approval:final_gate");
    expect(isHumanApprovalSignal("human_approval")).toBe(true);
    expect(isHumanApprovalSignal("human_approval:final_gate")).toBe(true);
    expect(isHumanApprovalSignal("override_params")).toBe(false);

    const parsed = parseHumanApprovalSignalPayload(
      JSON.stringify({ decision: "approve", note: "Ship it" }),
      "operator",
    );
    expect(parsed).toEqual({
      decision: "approved",
      reviewer: "operator",
      note: "Ship it",
    });

    const rewind = parseHumanApprovalSignalPayload(
      JSON.stringify({ decision: "rewind", rewindToStage: "script" }),
      "reviewer-1",
    );
    expect(rewind).toEqual({
      decision: "rewind",
      reviewer: "reviewer-1",
      rewindToStage: "script",
    });
  });

  it("reads the tags and fields of a review page beside the decision", () => {
    const sent = { decision: "bad", note: " ", tags: ["hands"], data: { likeness: 2 } };
    expect(parseHumanApprovalSignalPayload(JSON.stringify(sent), "ann", "from the signal")).toEqual({
      decision: "rejected",
      reviewer: "ann",
      note: "from the signal",
      tags: ["hands"],
      data: { likeness: 2 },
    });
  });

  it("finds no decision in a payload that is no JSON, or says something else", () => {
    for (const payload of ["{", "[]", '{"decision":"maybe"}', '{"decision":"constructor"}', '{"decision":"good","tags":"hands"}']) {
      expect(parseHumanApprovalSignalPayload(payload, "ann"), payload).toBeNull();
    }
  });
});
