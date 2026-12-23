import { RUN_STATUSES, type RunStatus } from "@factorify/factory-runs";
import { describe, expect, it } from "vitest";
import { deriveProposalStatus, PROPOSAL_STATUSES, type ProposalStatus } from "./proposals";

describe("deriveProposalStatus", () => {
  const cases: ReadonlyArray<{
    readonly runStatus: RunStatus;
    readonly armStatus: "candidate" | "active" | "retired" | null;
    readonly refused: boolean;
    readonly expected: ProposalStatus;
  }> = [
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
  it.each(cases)(
    "maps runStatus=$runStatus armStatus=$armStatus refused=$refused to $expected",
    ({ runStatus, armStatus, refused, expected }) => {
      const status = deriveProposalStatus({ runStatus, armStatus, refused });
      expect(status).toBe(expected);
      expect(PROPOSAL_STATUSES).toContain(status);
    },
  );

  // @spec INV-GEPA-015
  it("covers every RunStatus and produces every ProposalStatus", () => {
    const seenRunStatuses = new Set(cases.map((c) => c.runStatus));
    for (const runStatus of RUN_STATUSES) expect(seenRunStatuses.has(runStatus)).toBe(true);
    const seenProposalStatuses = new Set(cases.map((c) => c.expected));
    for (const proposalStatus of PROPOSAL_STATUSES) expect(seenProposalStatuses.has(proposalStatus)).toBe(true);
  });
});
