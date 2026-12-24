import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { asc, eq } from "drizzle-orm";
import type { Schema } from "effect";
import { Effect } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { makeDurableWorkflow } from "./durable-workflow";
import { cancelRunInTransaction } from "./run-cancellation";
import { entryOutcome, findEntry, finishEntry, forgetEntries, forgottenValue, liveEntries, markAwaited, startEntry } from "./run-entries";
import { workflowJournal } from "./schema";
import { openDurableWorkflowDb, runState, seedRun } from "./testing";

const AT = "2026-12-21T00:00:00.000Z";
const LATER = "2026-12-21T01:00:00.000Z";
const started = { runId: "r1", kind: "step", attempt: 1, workerId: "w1", at: AT } as const;
const value = (json: Schema.Json) => ({ ok: true, value: json }) as const;
/** Every row of a run's journal, oldest first. */
const journalOf = (db: ControlPlaneSqlite, runId: string) =>
  db.select().from(workflowJournal).where(eq(workflowJournal.run_id, runId)).orderBy(asc(workflowJournal.created_at)).all();

describe("durable journal results", () => {
  // @spec INV-WF-001
  it("keeps the first outcome when the same step is finished again, whatever the second one says", () => {
    const { db } = openDurableWorkflowDb();
    const row = startEntry(db, { ...started, name: "voice" });
    expect(entryOutcome(row)).toBeUndefined();

    // Two attempts read the unfinished step; both report it.
    expect(finishEntry(db, row, { outcome: value({ cost: 2 }), at: AT })).toBe(true);
    expect(finishEntry(db, row, { outcome: value({ cost: 1 }), at: LATER })).toBe(false);
    expect(finishEntry(db, row, { outcome: { ok: false, error: { signature: "late", message: "late" } }, at: LATER })).toBe(false);

    const kept = findEntry(db, "r1", "voice");
    expect(kept && entryOutcome(kept)).toEqual(value({ cost: 2 }));
    expect(journalOf(db, "r1").map((entry) => [entry.status, entry.finished_at])).toEqual([["completed", AT]]);
  });

  // @spec INV-WF-001
  it("has one live entry for a name, so a step cannot be started twice", () => {
    const { db } = openDurableWorkflowDb();
    startEntry(db, { ...started, name: "voice" });
    expect(() => startEntry(db, { ...started, name: "voice", attempt: 2 })).toThrow(/UNIQUE|Failed query/);
    expect(liveEntries(db, "r1")).toHaveLength(1);
  });
});

describe("durable journal invalidation", () => {
  // @spec INV-DUR-020
  it("marks forgotten entries invalidated and keeps them, freeing their names so the steps run again", () => {
    const { db } = openDurableWorkflowDb();
    for (const name of ["script", "render", "publish"]) finishEntry(db, startEntry(db, { ...started, name }), { outcome: value(name), at: AT });
    const originalKeys = new Map(journalOf(db, "r1").map((entry) => [entry.id, entry.idempotency_key]));
    const named = (...names: ReadonlyArray<string>) => liveEntries(db, "r1").filter((entry) => names.includes(entry.activity_name));

    expect(forgetEntries(db, named("render", "publish"), LATER)).toEqual(["step:r1:render", "step:r1:publish"]);

    const journal = journalOf(db, "r1");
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
    const after = journalOf(db, "r1");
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
  it.effect("finishes the timers due at the injected time, and wakes only the runs put down for one", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    const sleep = (runId: string, status: string, wakeAt: string) => {
      seedRun(raw, { id: runId, status });
      startEntry(db, { ...started, runId, name: "pause", kind: "timer", wait: { kind: "timer", name: "pause", durationMs: 1000 }, wakeAt });
      if (status === "sleeping") markAwaited(db, runId, ["pause"]);
    };
    sleep("overdue", "sleeping", "2000-01-01T00:00:00.000Z");
    sleep("on-time", "sleeping", now);
    // Due by the wall clock, but not at the injected time.
    sleep("later", "sleeping", "2000-01-03T00:00:00.000Z");
    sleep("busy", "running", "2000-01-01T00:00:00.000Z");
    sleep("cancelled", "sleeping", "2000-01-01T00:00:00.000Z");
    cancelRunInTransaction(db, { runId: "cancelled", actor: "operator", reason: "not needed", at: AT });

    expect(yield* workflow.wakeDueClocks({ now })).toMatchObject({ wokenCount: 2, events: [{ eventType: "run_transitioned" }, { eventType: "run_transitioned" }] });
    const runs = ["overdue", "on-time", "later", "busy", "cancelled"];
    expect(runs.map((id) => runState(raw, id).status)).toEqual(["queued", "queued", "sleeping", "running", "cancelled"]);
    expect(runState(raw, "overdue").leased_by_worker).toBeNull();
    const timers = runs.flatMap((id) => journalOf(db, id));
    expect(timers.map((entry) => [entry.status, entry.finished_at])).toEqual([
      ["completed", now], ["completed", now], ["sleeping", null], ["completed", now], ["invalidated", null],
    ]);

    expect(yield* workflow.wakeDueClocks({ now })).toEqual({ wokenCount: 0, events: [] });
  }));
});
