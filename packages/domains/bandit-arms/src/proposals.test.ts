import { RUN_STATUSES, type RunStatus } from "@domains/factory-runs";
import type { ArmStatus } from "@factorify/sdk/factory-settings";
import { describe, expect, it } from "vitest";
import { PROPOSAL_STATUSES, type ProposalStatus } from "./arm-schema";
import { deriveProposalStatus } from "./proposals";

describe("the status of a proposal", () => {
  const cases: ReadonlyArray<{ readonly runStatus: RunStatus; readonly armStatus: ArmStatus | null; readonly refused: boolean; readonly expected: ProposalStatus }> = [
    { runStatus: "queued", armStatus: null, refused: false, expected: "queued" },
    { runStatus: "sleeping", armStatus: null, refused: false, expected: "queued" },
    { runStatus: "paused", armStatus: null, refused: false, expected: "queued" },
    { runStatus: "waiting-human-review", armStatus: null, refused: false, expected: "queued" },
    { runStatus: "running", armStatus: null, refused: false, expected: "running" },
    { runStatus: "passed", armStatus: null, refused: false, expected: "collecting" },
    { runStatus: "passed", armStatus: null, refused: true, expected: "refused" },
    { runStatus: "passed", armStatus: "candidate", refused: false, expected: "awaiting_decision" },
    { runStatus: "passed", armStatus: "active", refused: false, expected: "activated" },
    { runStatus: "passed", armStatus: "retired", refused: false, expected: "retired" },
    { runStatus: "failed", armStatus: null, refused: false, expected: "failed" },
    { runStatus: "rejected", armStatus: null, refused: false, expected: "failed" },
    { runStatus: "timed_out", armStatus: null, refused: false, expected: "failed" },
    { runStatus: "cancelled", armStatus: null, refused: false, expected: "cancelled" },
    { runStatus: "terminated", armStatus: null, refused: false, expected: "cancelled" },
  ];

  // @spec INV-GEPA-015
  it.each(cases)("is $expected when its run is $runStatus, its arm $armStatus and refused $refused", ({ expected, ...of }) => {
    expect(deriveProposalStatus(of)).toBe(expected);
  });

  // @spec INV-GEPA-015
  it("is known for every status of a run, and comes to each of its own", () => {
    expect(new Set(cases.map(({ runStatus }) => runStatus))).toEqual(new Set(RUN_STATUSES));
    expect(new Set(cases.map(({ expected }) => expected))).toEqual(new Set(PROPOSAL_STATUSES));
  });

  it("is failed when a newer version gave its run a status that this one does not know", () => {
    expect(deriveProposalStatus({ runStatus: "evaporated", armStatus: null, refused: false })).toBe("failed");
  });
});
