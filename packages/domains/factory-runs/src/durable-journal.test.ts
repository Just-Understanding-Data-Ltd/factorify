import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, type Schema } from "effect";
import { describe, expect, it } from "vitest";
import { makeDurableWorkflow } from "./durable-workflow";
import { entryOutcome, findEntry, finishEntry, forgetEntries, forgottenValue, liveEntries, startEntry } from "./run-entries";
import { workflowJournal } from "./schema";
import { createWorkflowJournalFactory, openDurableWorkflowDb, runState, seedRun } from "./testing";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const AT = "2026-12-21T00:00:00.000Z";
const LATER = "2026-12-21T01:00:00.000Z";
const started = { runId: "r1", kind: "step", attempt: 1, workerId: "w1", at: AT } as const;
const value = (json: Schema.Json) => ({ ok: true, value: json }) as const;

describe("durable journal results", () => {
  // @spec INV-DUR-019
  it("keeps the first outcome when the same step is finished again, whatever the second one says", async () => {
    const { db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    const row = startEntry(db, { ...started, name: "voice" });
    expect(entryOutcome(row)).toBeUndefined();

    // Two attempts read the unfinished step; both report it.
    expect(finishEntry(db, row, { outcome: value({ cost: 2 }), at: AT })).toBe(true);
    expect(finishEntry(db, row, { outcome: value({ cost: 1 }), at: LATER })).toBe(false);
    expect(finishEntry(db, row, { outcome: { ok: false, error: { signature: "late", message: "late" } }, at: LATER })).toBe(false);

    const kept = findEntry(db, "r1", "voice");
    expect(kept && entryOutcome(kept)).toEqual(value({ cost: 2 }));
    const journal = await run(workflow.listJournalForRun("r1"));
    expect(journal.map((entry) => [entry.status, entry.finished_at])).toEqual([["completed", AT]]);
  });

  // @spec INV-DUR-019
  it("has one live entry for a name, so a step cannot be started twice", () => {
    const { db } = openDurableWorkflowDb();
    startEntry(db, { ...started, name: "voice" });
    expect(() => startEntry(db, { ...started, name: "voice", attempt: 2 })).toThrow(/UNIQUE|Failed query/);
    expect(liveEntries(db, "r1")).toHaveLength(1);
  });
});

describe("durable journal invalidation", () => {
  // @spec INV-DUR-020
  it("marks forgotten entries invalidated and keeps them, freeing their names so the steps run again", async () => {
    const { db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    for (const name of ["script", "render", "publish"]) finishEntry(db, startEntry(db, { ...started, name }), { outcome: value(name), at: AT });
    const originalKeys = new Map((await run(workflow.listJournalForRun("r1"))).map((entry) => [entry.id, entry.idempotency_key]));
    const named = (...names: ReadonlyArray<string>) => liveEntries(db, "r1").filter((entry) => names.includes(entry.activity_name));

    expect(forgetEntries(db, named("render", "publish"), LATER)).toEqual(["step:r1:render", "step:r1:publish"]);

    const journal = await run(workflow.listJournalForRun("r1"));
    expect(journal).toHaveLength(3);
    const invalidated = journal.filter((entry) => entry.status === "invalidated");
    expect(invalidated).toHaveLength(2);
    for (const entry of invalidated) {
      expect(entry.idempotency_key).toBe(`${originalKeys.get(entry.id) ?? ""}#invalidated:${entry.id}`);
      expect(entry.updated_at).toBe(LATER);
    }
    expect(liveEntries(db, "r1").map((entry) => entry.activity_name)).toEqual(["script"]);
    expect(findEntry(db, "r1", "render")).toBeUndefined();
    expect(forgottenValue(db, "r1", "render")).toBe("render");

    // The name is free: the step runs again instead of answering with the stale value.
    finishEntry(db, startEntry(db, { ...started, name: "render", at: LATER }), { outcome: value("again"), at: LATER });
    const again = findEntry(db, "r1", "render");
    expect(again && entryOutcome(again)).toEqual(value("again"));

    // Forgetting it once more re-keys only the live row; the one forgotten before keeps its history.
    expect(forgetEntries(db, named("render"), LATER)).toEqual(["step:r1:render"]);
    const after = await run(workflow.listJournalForRun("r1"));
    expect(after).toHaveLength(4);
    expect(after.filter((entry) => entry.status === "invalidated")).toHaveLength(3);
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
