import type { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { run } from "@factorify/testing/testing";
import { openAttempt } from "./run-attempts";
import { requestRunCancel } from "./run-cancellation";
import { heldRuns, leaseFence, releaseRuns, renewRunLease } from "./run-leases";
import { transitionRun } from "./run-state-machine";
import { factoryRuns } from "./schema";
import { createFactoryRunsFactory, eventsOf, openDurableWorkflowDb } from "./testing";

const T0 = Date.parse("2026-12-21T10:00:00.000Z");
const at = (seconds: number): Date => new Date(T0 + seconds * 1000);
const retry = { initialIntervalSec: 30, backoffCoefficient: 2, maxIntervalSec: 600, maxAttempts: 2 };

type Row = Partial<typeof factoryRuns.$inferInsert>;

/** Runs that worker w1 holds on their first attempt until 90 seconds after the start, unless a row says otherwise. */
const setup = (...rows: ReadonlyArray<Row>) => {
  const { db, raw } = openDurableWorkflowDb();
  for (const row of rows) {
    const { id, attempts, leased_by_worker: workerId } = db
      .insert(factoryRuns)
      .values(createFactoryRunsFactory({ status: "running", current_stage: "render", leased_by_worker: "w1", lease_expires_at: at(90).toISOString(), attempts: 1, ...row }))
      .returning()
      .get();
    for (let attempt = 1; attempt <= (attempts ?? 0); attempt += 1) {
      openAttempt(db, { runId: id, attempt, workerId: workerId ?? "w1", stageId: "render", at: at(0).toISOString() });
    }
  }
  const find = (id: string) => db.select().from(factoryRuns).where(eq(factoryRuns.id, id)).get();
  return { db, raw, find };
};

const attemptsOf = (raw: DatabaseSync, runId: string) =>
  raw.prepare(`SELECT attempt, status, output_json FROM run_activities WHERE run_id = ? ORDER BY attempt`).all(runId);

describe("renewing a lease", () => {
  // @spec INV-DISPATCH-002
  it("moves the expiry for the holder of the current attempt, until the instant the lease expires", () => {
    const { db, find } = setup({ id: "r1", attempts: 2 }, { id: "held", status: "waiting-human-review" });
    const renew = (seconds: number, { workerId = "w1", attempt = 2, runId = "r1" } = {}) =>
      renewRunLease(db, workerId, { runId, attempt, leaseTtlSec: 90, now: at(seconds) });
    const refused = { renewed: false, leaseExpiresAt: null, cancelRequested: false };

    expect(renew(90)).toEqual(refused);
    expect(renew(10, { attempt: 1 })).toEqual(refused);
    expect(renew(10, { workerId: "w2" })).toEqual(refused);
    expect(renew(10, { runId: "held", attempt: 1 })).toEqual(refused);
    expect(renew(10, { runId: "nobody" })).toEqual(refused);
    expect(find("r1")?.lease_expires_at).toBe(at(90).toISOString());

    expect(renew(89)).toEqual({ renewed: true, leaseExpiresAt: at(179).toISOString(), cancelRequested: false });
    expect(find("r1")).toMatchObject({ lease_expires_at: at(179).toISOString(), updated_at: at(89).toISOString() });
  });

  // @spec INV-DISPATCH-005
  it("says that the run is asked to cancel, whether it renews or not", async () => {
    const { db } = setup({ id: "r1" });
    await run(requestRunCancel(db, { runId: "r1", actor: "jo", at: at(1).toISOString() }));
    const renew = (seconds: number) => renewRunLease(db, "w1", { runId: "r1", attempt: 1, leaseTtlSec: 90, now: at(seconds) });
    expect(renew(2)).toMatchObject({ renewed: true, cancelRequested: true });
    expect(renew(500)).toMatchObject({ renewed: false, cancelRequested: true });
  });
});

describe("completing an attempt", () => {
  // @spec INV-DISPATCH-011
  it("counts only for the worker, the attempt and the time of a lease that holds", () => {
    const { db, find } = setup({ id: "r1", attempts: 2 });
    const complete = ({ workerId = "w1", attempt = 2, seconds = 89 } = {}) => {
      const time = at(seconds).toISOString();
      const where = leaseFence({ workerId, attempt, at: time });
      return transitionRun(db, { runId: "r1", from: ["running"], to: "passed", kind: "complete", actor: "worker:w1", at: time, where }).ok;
    };
    expect(complete({ workerId: "w2" })).toBe(false);
    expect(complete({ attempt: 1 })).toBe(false);
    expect(complete({ seconds: 90 })).toBe(false);
    expect(find("r1")?.status).toBe("running");
    expect(complete()).toBe(true);
    expect(find("r1")?.status).toBe("passed");
  });
});

describe("releasing runs", () => {
  // @spec INV-DISPATCH-003
  // @spec INV-DISPATCH-004
  // @spec INV-DISPATCH-009
  it("requeues, dead-letters or cancels each run of a worker, and closes its attempt", async () => {
    const { db, raw, find } = setup({ id: "again" }, { id: "spent", attempts: 2 }, { id: "stopped", attempts: 2 }, { id: "other", leased_by_worker: "w2" }, { id: "waits", status: "waiting-human-review" });
    await run(requestRunCancel(db, { runId: "stopped", actor: "jo", reason: "wrong brief", at: at(1).toISOString() }));

    const released = releaseRuns(db, { held: { by: "w1" }, kind: "reclaim", actor: "system:reaper", retry, now: at(10) });
    expect(released).toMatchObject({ requeued: 1, deadLettered: 1, cancelled: 1 });
    expect(released.events.map(({ runId, eventType }) => [runId, eventType])).toEqual([
      ["again", "run_transitioned"],
      ["again", "run_attempt_closed"],
      ["spent", "run_dead_lettered"],
      ["spent", "run_attempt_closed"],
      ["stopped", "run_cancelled"],
      ["stopped", "run_attempt_closed"],
    ]);

    const free = { leased_by_worker: null, lease_expires_at: null };
    expect(find("again")).toMatchObject({ ...free, status: "queued", not_before: at(40).toISOString() });
    expect(find("spent")).toMatchObject({ ...free, status: "failed", last_error: "max_attempts_exceeded", not_before: null });
    expect(find("stopped")).toMatchObject({ ...free, status: "cancelled", not_before: null });
    expect(find("other")).toMatchObject({ status: "running", leased_by_worker: "w2" });
    expect(find("waits")).toMatchObject({ status: "waiting-human-review", leased_by_worker: "w1" });

    expect(attemptsOf(raw, "again")).toMatchObject([{ attempt: 1, status: "timed_out", output_json: '{"outcome":"requeued"}' }]);
    expect(attemptsOf(raw, "spent")[1]).toMatchObject({ attempt: 2, status: "timed_out", output_json: '{"outcome":"dead_lettered"}' });
    expect(attemptsOf(raw, "stopped")[1]).toMatchObject({ attempt: 2, status: "cancelled", output_json: '{"outcome":"cancelled"}' });
    expect(eventsOf(raw, "stopped")).toContainEqual(
      expect.objectContaining({ type: "run_cancelled", actor: "system:reaper", kind: "reclaim", reason: "cancel_requested", requestedBy: "jo", requestReason: "wrong brief" }),
    );
  });

  // @spec INV-DISPATCH-003
  // @spec INV-DISPATCH-009
  it("queues the runs of a worker that stops at once, whatever number of tries they have used", async () => {
    const { db, raw, find } = setup({ id: "spent", attempts: 2 }, { id: "stopped" });
    await run(requestRunCancel(db, { runId: "stopped", actor: "jo", at: at(1).toISOString() }));
    const released = releaseRuns(db, { held: { by: "w1" }, kind: "release", actor: "worker:w1", retry, now: at(10) });
    expect(released).toMatchObject({ requeued: 1, deadLettered: 0, cancelled: 1 });
    expect(find("spent")).toMatchObject({ status: "queued", not_before: null, leased_by_worker: null });
    expect(attemptsOf(raw, "spent")[1]).toMatchObject({ attempt: 2, status: "cancelled", output_json: '{"outcome":"released"}' });
    expect(find("stopped")).toMatchObject({ status: "cancelled" });
  });

  it("takes the runs whose lease has expired at an instant, that instant included, and none without a lease", () => {
    const { db, find } = setup({ id: "due" }, { id: "early", lease_expires_at: at(91).toISOString() }, { id: "none", lease_expires_at: null }, { id: "nobody", leased_by_worker: null });
    const released = releaseRuns(db, { held: { expiredAt: at(90).toISOString() }, kind: "reclaim", actor: "system:reaper", retry, now: at(90) });
    expect(released).toMatchObject({ requeued: 2, deadLettered: 0, cancelled: 0 });
    expect(["due", "early", "none", "nobody"].map((id) => find(id)?.status)).toEqual(["queued", "running", "running", "queued"]);
    // A run without a worker says so in its event.
    expect(released.events.filter(({ runId }) => runId === "nobody").map(({ workerId }) => workerId)).toEqual(["unknown", "unknown"]);
  });

  it("does nothing when there is nothing to release", () => {
    const { db } = setup();
    expect(releaseRuns(db, { held: { by: "w1" }, kind: "release", actor: "worker:w1", retry, now: at(0) })).toEqual({ requeued: 0, deadLettered: 0, cancelled: 0, events: [] });
  });
});

describe("the runs that workers hold", () => {
  it("lists every running run by its worker, newest first, however many there are", async () => {
    const many = Array.from({ length: 201 }, (_, index) => ({ id: `run_${String(index).padStart(3, "0")}`, title: `Title ${index}`, created_at: at(index).toISOString() }));
    const { db, raw } = setup(
      { id: "oldest", leased_by_worker: "w2", title: "Old", current_stage: "script", created_at: at(-1).toISOString() },
      { id: "waits", leased_by_worker: "w2", status: "waiting-human-review" },
      { id: "nobody", leased_by_worker: null },
      ...many,
    );
    const prepare = vi.spyOn(raw, "prepare");
    const held = await run(heldRuns(db));
    const [[read] = []] = prepare.mock.calls;
    prepare.mockRestore();

    expect([...held.keys()].sort()).toEqual(["w1", "w2"]);
    expect(held.get("w2")).toEqual([{ runId: "oldest", title: "Old", step: "script" }]);
    expect(held.get("w1")).toHaveLength(201);
    expect(held.get("w1")?.[0]).toEqual({ runId: "run_200", title: "Title 200", step: "render" });
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${read}`).all("running").map(({ detail }) => detail);
    expect(plan).toEqual(["SEARCH factory_runs USING INDEX idx_runs_status_keyset (status=?)"]);
  });

  it("holds nothing when no run is under way", async () => {
    expect((await run(heldRuns(setup().db))).size).toBe(0);
  });
});
