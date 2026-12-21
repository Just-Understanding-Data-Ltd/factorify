import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeRunHierarchy, type RunActivityStatus } from "./run-hierarchy";
import { runActivities } from "./schema.control-plane";
import { codeOf, createControlPlaneRunsTable, createControlPlaneTable, seedRun } from "./testing";

const openDb = () => {
  const raw = new DatabaseSync(":memory:");
  createControlPlaneTable(raw, runActivities);
  createControlPlaneRunsTable(raw);
  // run_a is running on w1's lease for attempt 1, so w1 may write its activities (INV-DUR-028).
  seedRun(raw, { id: "run_a" });
  raw.prepare(`UPDATE factory_runs SET attempts = 1 WHERE id = 'run_a'`).run();
  return drizzle({ client: raw });
};

const holder = { workerId: "w1", attempt: 1 } as const;

const FINISHED: ReadonlyArray<RunActivityStatus> = ["completed", "failed", "cancelled", "timed_out"];
const base = { stageId: "render", activityName: "render-video" } as const;

describe("finished activities are immutable", () => {
  // @spec INV-DUR-027
  it("refuses any write to a completed, failed, cancelled or timed_out activity with conflict and leaves the row unchanged", async () => {
    const db = openDb();
    const hierarchy = makeRunHierarchy(db);
    for (const finished of FINISHED) {
      const started = await Effect.runPromise(hierarchy.upsertActivity("run_a", { ...base, status: "running", workerId: "w1" }, holder));
      const done = await Effect.runPromise(
        hierarchy.upsertActivity("run_a", { ...base, activityId: started.id, status: finished, outputJson: '{"v":1}' }, holder),
      );
      const stored = db.select().from(runActivities).where(eq(runActivities.id, done.id)).get();

      for (const status of ["scheduled", "running", ...FINISHED] as const) {
        const write = hierarchy.upsertActivity("run_a", {
          ...base,
          activityId: done.id,
          status,
          workerId: "w2",
          outputJson: '{"v":2}',
          costMillicents: 99,
        }, holder);
        expect([finished, status, await Effect.runPromise(codeOf(write))]).toEqual([finished, status, "conflict"]);
      }
      expect(db.select().from(runActivities).where(eq(runActivities.id, done.id)).get()).toEqual(stored);
    }
  });

  // @spec INV-DUR-027
  it("still moves an open activity from scheduled to running to finished", async () => {
    const hierarchy = makeRunHierarchy(openDb());
    const scheduled = await Effect.runPromise(hierarchy.upsertActivity("run_a", { ...base, status: "scheduled" }, holder));
    const running = await Effect.runPromise(
      hierarchy.upsertActivity("run_a", { ...base, activityId: scheduled.id, status: "running" }, holder),
    );
    const done = await Effect.runPromise(
      hierarchy.upsertActivity("run_a", { ...base, activityId: scheduled.id, status: "completed", outputJson: "{}" }, holder),
    );
    expect([scheduled.status, running.status, done.status]).toEqual(["scheduled", "running", "completed"]);
  });
});
