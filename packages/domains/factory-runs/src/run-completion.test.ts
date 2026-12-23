import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { findCompletingRun, reportedResult } from "./run-completion";
import { leaseFence } from "./run-leases";
import { transitionRun } from "./run-state-machine";
import { factoryRuns } from "./schema";
import { createFactoryRunsFactory, openDurableWorkflowDb } from "./testing";

const AT = "2026-12-21T10:00:00.000Z";
const LATER = "2026-12-21T10:00:00.001Z";
const kept = { rubric_score: 70, blocker_count: 2, final_artifact_uri: "file:///old", final_artifact_sha256: "old" };

const setup = () => {
  const { db } = openDurableWorkflowDb();
  db.insert(factoryRuns)
    .values(createFactoryRunsFactory({ id: "r1", factory_id: "f1", queue_id: "q1", arm_id: "a1", status: "running", leased_by_worker: "w1", lease_expires_at: LATER, attempts: 2, ...kept }))
    .run();
  const complete = (reported: Parameters<typeof reportedResult>[0], lease = {}) =>
    transitionRun(db, {
      runId: "r1",
      from: ["running"],
      to: "passed",
      kind: "complete",
      actor: "worker:w1",
      at: AT,
      set: reportedResult(reported),
      where: leaseFence({ workerId: "w1", attempt: 2, at: AT, ...lease }),
    }).ok;
  return { db, complete, row: () => db.select().from(factoryRuns).where(eq(factoryRuns.id, "r1")).get() };
};

describe("a completion", () => {
  it("reads the run it is for, and finds none for an unknown one", () => {
    const { db } = setup();
    expect(findCompletingRun(db, "r1")).toEqual({ factory_id: "f1", queue_id: "q1", arm_id: "a1", attempts: 2, rubric_score: 70 });
    expect(findCompletingRun(db, "nobody")).toBeUndefined();
  });

  // @spec INV-DISPATCH-011
  it("counts only for the worker, the attempt and the time of a lease that holds", () => {
    const { complete, row } = setup();
    expect(complete({}, { workerId: "w2" })).toBe(false);
    expect(complete({}, { attempt: 1 })).toBe(false);
    expect(complete({}, { at: LATER })).toBe(false);
    expect(row()?.status).toBe("running");
    expect(complete({})).toBe(true);
    expect(row()?.status).toBe("passed");
  });

  it("keeps what the run had where the attempt says nothing", () => {
    const { complete, row } = setup();
    expect(complete({ rubricScore: undefined })).toBe(true);
    expect(row()).toMatchObject(kept);
  });

  it("takes a zero and an empty text for an answer", () => {
    const { complete, row } = setup();
    expect(complete({ rubricScore: 0, blockerCount: 0, artifactUri: "", artifactSha256: "new" })).toBe(true);
    expect(row()).toMatchObject({ rubric_score: 0, blocker_count: 0, final_artifact_uri: "", final_artifact_sha256: "new" });
  });
});
