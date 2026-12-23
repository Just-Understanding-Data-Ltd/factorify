import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { findCompletingRun } from "./run-completion";
import { leaseFence } from "./run-leases";
import { transitionRun } from "./run-state-machine";
import { factoryRuns } from "./schema";
import { insertRuns, openDurableWorkflowDb } from "./testing";

const AT = "2026-12-21T10:00:00.000Z";
const LATER = "2026-12-21T10:00:00.001Z";

const setup = () => {
  const { db } = openDurableWorkflowDb();
  insertRuns(db, { id: "r1", queue_id: "q1", arm_id: "a1", status: "running", leased_by_worker: "w1", lease_expires_at: LATER, attempts: 2, rubric_score: 70 });
  const complete = (lease = {}) =>
    transitionRun(db, {
      runId: "r1",
      from: ["running"],
      to: "passed",
      kind: "complete",
      actor: "worker:w1",
      at: AT,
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
    expect(complete({ workerId: "w2" })).toBe(false);
    expect(complete({ attempt: 1 })).toBe(false);
    expect(complete({ at: LATER })).toBe(false);
    expect(row()?.status).toBe("running");
    expect(complete()).toBe(true);
    expect(row()?.status).toBe("passed");
  });
});
