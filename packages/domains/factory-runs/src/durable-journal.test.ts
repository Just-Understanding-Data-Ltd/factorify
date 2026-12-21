import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { makeDurableWorkflow, recordStageOverride } from "./durable-workflow";
import { forgetStageResults } from "./stale-run-work";
import { workflowJournal } from "./schema.control-plane";
import { createWorkflowJournalFactory, openDurableWorkflowDb, runState, seedRun } from "./testing";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const Cost = Schema.Struct({ cost: Schema.Number });

describe("durable journal results", () => {
  // @spec INV-DUR-019
  it("keeps the first completed result when a concurrent execution of the same key finishes later", async () => {
    const { db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    const activity = (execute: Effect.Effect<{ readonly cost: number }>) =>
      workflow.runDurableActivity({ runId: "r1", activityName: "tts", idempotencyKey: "r1:tts", result: Cost, execute });

    // The slow execution started first; a second execution of the same key completes while it runs.
    const slow = activity(
      Effect.gen(function* () {
        const fast = yield* activity(Effect.succeed({ cost: 2 })).pipe(Effect.orDie);
        expect(fast).toEqual({ value: { cost: 2 }, replayed: false });
        return { cost: 1 };
      }),
    );
    expect(await run(slow)).toEqual({ value: { cost: 2 }, replayed: true });

    let executions = 0;
    const replay = await run(activity(Effect.sync(() => ({ cost: (executions += 1) }))));
    expect(replay).toEqual({ value: { cost: 2 }, replayed: true });
    expect(executions).toBe(0);
    const journal = await run(workflow.listJournalForRun("r1"));
    expect(journal.map((entry) => [entry.status, entry.result_json])).toEqual([["completed", '{"cost":2}']]);
  });

  // @spec INV-DUR-019
  it("completes a key whose journal row is not yet completed", async () => {
    const { db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    db.insert(workflowJournal)
      .values(createWorkflowJournalFactory({ run_id: "r1", idempotency_key: "r1:tts", status: "running", result_json: null }))
      .run();
    const out = await run(
      workflow.runDurableActivity({
        runId: "r1",
        activityName: "tts",
        idempotencyKey: "r1:tts",
        result: Cost,
        execute: Effect.succeed({ cost: 7 }),
      }),
    );
    expect(out).toEqual({ value: { cost: 7 }, replayed: false });
    expect((await run(workflow.listJournalForRun("r1")))[0]).toMatchObject({ status: "completed", result_json: '{"cost":7}' });
  });
});

describe("durable journal invalidation", () => {
  // @spec INV-DUR-020
  it("marks a resumed stage's results invalidated and keeps them, freeing the key so the stage runs again", async () => {
    const { db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    for (const stage of ["script", "render", "publish"]) {
      db.insert(workflowJournal)
        .values(
          createWorkflowJournalFactory({
            run_id: "r1",
            activity_name: stage,
            idempotency_key: `r1:${stage}`,
            status: "completed",
            result_json: '{"cost":1}',
            created_at: `2026-12-21T00:00:0${stage.length}Z`,
          }),
        )
        .run();
    }
    recordStageOverride(db, { runId: "r1", stageId: "render", inputJson: '{"v":1}' }, "2026-12-21T00:00:09Z");
    const originalKeys = new Map((await run(workflow.listJournalForRun("r1"))).map((entry) => [entry.id, entry.idempotency_key]));

    const invalidated = forgetStageResults(db, "r1", ["render", "publish"], "2026-12-21T01:00:00Z");
    expect([...invalidated].sort()).toEqual(["r1:publish", "r1:render", "r1:render:override"]);

    const journal = await run(workflow.listJournalForRun("r1"));
    expect(journal).toHaveLength(4);
    const byStatus = (status: string) => journal.filter((entry) => entry.status === status);
    expect(byStatus("completed").map((entry) => entry.idempotency_key)).toEqual(["r1:script"]);
    for (const entry of byStatus("invalidated")) {
      expect(entry.idempotency_key).toBe(`${originalKeys.get(entry.id) ?? ""}#invalidated:${entry.id}`);
      expect(entry.updated_at).toBe("2026-12-21T01:00:00Z");
    }
    expect(byStatus("invalidated")).toHaveLength(3);

    // The original key is free: the stage executes again instead of replaying the stale result.
    const rerun = await run(
      workflow.runDurableActivity({
        runId: "r1",
        activityName: "render",
        idempotencyKey: "r1:render",
        result: Cost,
        execute: Effect.succeed({ cost: 5 }),
      }),
    );
    expect(rerun).toEqual({ value: { cost: 5 }, replayed: false });

    // A second invalidation re-keys only the live rows; earlier invalidated rows keep their history.
    expect(forgetStageResults(db, "r1", ["render"], "2026-12-21T02:00:00Z")).toEqual(["r1:render"]);
    const after = await run(workflow.listJournalForRun("r1"));
    expect(after).toHaveLength(5);
    expect(after.filter((entry) => entry.status === "invalidated")).toHaveLength(4);
  });

  // @spec INV-DUR-020
  it("deletes from workflow_journal nowhere but the retention sweep", () => {
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    const sources = (dir: string): ReadonlyArray<string> =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) return [];
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return sources(path);
        return /\.(ts|tsx|mts)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
      });
    const deletes = /delete\(\s*workflowJournal\b|DELETE\s+FROM\s+workflow_journal\b/i;
    const offenders = ["apps", "packages"]
      .flatMap((top) => sources(join(root, top)))
      .filter((path) => !path.endsWith("/run-retention.ts") && deletes.test(readFileSync(path, "utf8")))
      .map((path) => relative(root, path));
    expect(offenders).toEqual([]);
  });
});

describe("durable clocks", () => {
  const now = "2000-01-02T00:00:00.000Z";

  // @spec INV-DUR-021
  it("wakes only sleeping runs whose clock is due at the injected time, and retires due clocks of runs that moved on", async () => {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    const clock = (runId: string, wakeAt: string) =>
      db.insert(workflowJournal).values(createWorkflowJournalFactory({ run_id: runId, status: "sleeping", wake_at: wakeAt })).run();
    seedRun(raw, { id: "overdue", status: "sleeping" });
    seedRun(raw, { id: "on-time", status: "sleeping" });
    seedRun(raw, { id: "later", status: "sleeping" });
    seedRun(raw, { id: "moved-on", status: "running" });
    seedRun(raw, { id: "cancelled", status: "cancelled" });
    clock("overdue", "2000-01-01T00:00:00.000Z");
    clock("on-time", now);
    // Due by the wall clock, but not at the injected time.
    clock("later", "2000-01-03T00:00:00.000Z");
    clock("moved-on", "2000-01-01T00:00:00.000Z");
    clock("cancelled", "2000-01-01T00:00:00.000Z");

    expect(await run(workflow.wakeDueClocks({ now }))).toMatchObject({ wokenCount: 2, retiredCount: 2, events: [{ eventType: "run_transitioned" }, { eventType: "run_transitioned" }] });
    expect(runState(raw, "overdue")).toMatchObject({ status: "queued", leased_by_worker: null });
    expect(runState(raw, "on-time").status).toBe("queued");
    expect(runState(raw, "later").status).toBe("sleeping");
    expect(runState(raw, "moved-on").status).toBe("running");
    expect(runState(raw, "cancelled").status).toBe("cancelled");

    const clockOf = async (runId: string) => (await run(workflow.listJournalForRun(runId)))[0];
    expect(await clockOf("overdue")).toMatchObject({ status: "woken", updated_at: now });
    expect(await clockOf("later")).toMatchObject({ status: "sleeping" });
    expect(await clockOf("moved-on")).toMatchObject({ status: "retired", updated_at: now });
    expect(await clockOf("cancelled")).toMatchObject({ status: "retired" });

    // Retired clocks leave the due set, so the next sweep at the same time finds nothing to do.
    expect(await run(workflow.wakeDueClocks({ now }))).toEqual({ wokenCount: 0, retiredCount: 0, events: [] });
  });
});
