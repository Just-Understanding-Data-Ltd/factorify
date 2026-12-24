import { RUN_STATUSES, type RunStatus } from "@domains/factory-runs";
import { factoryEvents, factoryRuns } from "@domains/factory-runs/schema";
import { createFactoryEventsFactory, insertRuns } from "@domains/factory-runs/testing";
import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer/proposal";
import type { ArmStatus } from "@factorify/sdk/factory-settings";
import { openTestDb, plansOf } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { PROPOSAL_STATUSES, type ProposalStatus } from "./arm-schema";
import { countRunsSinceProposal, deriveProposalStatus, proposalsToCollect } from "./proposals";
import { banditArms } from "./schema";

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

it("counts the runs that ended since a proposal was last looked for, each once, and no further than was asked", () => {
  const { db } = openTestDb(factoryRuns, factoryEvents);
  const event = (event_type: string, minute: number, run_id: string | null, factory_id = "news") =>
    db.insert(factoryEvents).values(createFactoryEventsFactory({ event_type, run_id, factory_id, occurred_at: `2026-12-21T10:${10 + minute}:00.000Z`, payload_json: "{}" })).run();
  event("run_passed", 0, "before");
  event("gepa_proposal_skipped", 1, null);
  for (const [minute, id] of ["r1", "r2", "r1", "r3", "r4"].entries()) event(id === "r2" ? "run_failed" : "run_passed", 2 + minute, id);
  event("run_cancelled", 9, "r5");
  event("run_passed", 9, "elsewhere", "f2");
  expect([1, 3, 4, 100].map((most) => countRunsSinceProposal(db, "news", most))).toEqual([1, 3, 4, 4]);
});

// @spec INV-DISPATCH-102
it("asks when a factory was last looked at, and what became of a proposal, without going through its history", () => {
  const { db, raw } = openTestDb(factoryRuns, factoryEvents, banditArms);
  insertRuns(db, ...["p1", "p2", "p3"].map((id) => ({ id, factory_id: PROPOSAL_FACTORY_ID, status: "passed" })));
  const lookups = (read: () => void) => plansOf(raw, read).filter((plan) => plan.includes("idx_events_"));
  expect(lookups(() => countRunsSinceProposal(db, "news", 10))).toEqual([
    "SEARCH factory_events USING INDEX idx_events_type (event_type=?)",
    "SEARCH factory_events USING INDEX idx_events_factory (factory_id=? AND occurred_at>?)",
  ]);
  // Most of what a factory did is no metric, and it may never have had one.
  expect(lookups(() => countRunsSinceProposal(db, "news", 10, { scoreWeight: 1, metrics: [{ metric: "hold", weight: 1 }] }))).toEqual([
    "SEARCH factory_events USING INDEX idx_events_type (event_type=?)",
    "SEARCH factory_events USING INDEX idx_events_type (event_type=? AND occurred_at>?)",
  ]);
  expect(lookups(() => proposalsToCollect(db)).every((plan) => plan.includes("idx_events_run (run_id=?"))).toBe(true);
});
