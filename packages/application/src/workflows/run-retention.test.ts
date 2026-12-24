import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { pruneClosedRunHistory } from "@domains/factory-runs";
import { runClosings } from "@domains/factory-runs/schema";
import { createRunClosingsFactory, insertRuns } from "@domains/factory-runs/testing";
import { stepUsage } from "@domains/spend/schema";
import { createStepUsageFactory } from "@domains/spend/testing";
import { plansOf } from "@factorify/testing/testing";
import type { SqliteDb } from "../platform/db/sqlite";
import { openTestDb } from "../platform/testing";

// Retention on the live control-plane DDL: closed-run history is pruned after the retention
// period, open runs keep theirs, and the append-only logs are never touched.

const NOW = new Date("2026-12-21T12:00:00.000Z");
const OLD = "2026-09-01T00:00:00.000Z"; // well past 90 days before NOW
const RECENT = "2026-12-01T00:00:00.000Z"; // inside 90 days

const HISTORY_TABLES = ["workflow_journal", "workflow_signals", "run_activities", "run_spans"] as const;

/** A run with one row in every history table, one event and one audit entry. */
const seedRun = (db: SqliteDb, id: string, status: string, updatedAt: string) => {
  insertRuns(db.orm, { id, status, created_at: updatedAt, updated_at: updatedAt });
  db.raw
    .prepare(
      `INSERT INTO workflow_journal (id, run_id, activity_name, idempotency_key, status, created_at, updated_at)
       VALUES (?, ?, 'stage', ?, 'completed', ?, ?)`,
    )
    .run(`j-${id}`, id, `key-${id}`, updatedAt, updatedAt);
  db.raw
    .prepare(
      `INSERT INTO workflow_signals (id, run_id, signal_name, deferred_token, created_at) VALUES (?, ?, 'go', ?, ?)`,
    )
    .run(`s-${id}`, id, `tok-${id}`, updatedAt);
  db.raw
    .prepare(
      `INSERT INTO run_activities (id, run_id, stage_id, activity_name, scheduled_at, created_at, updated_at)
       VALUES (?, ?, 'stage', 'act', ?, ?, ?)`,
    )
    .run(`a-${id}`, id, updatedAt, updatedAt, updatedAt);
  db.raw
    .prepare(
      `INSERT INTO run_spans (id, trace_id, span_id, run_id, stage_id, stage_kind, status, started_at)
       VALUES (?, 'trace', ?, ?, 'stage', 'agent', 'ok', ?)`,
    )
    .run(`sp-${id}`, `span-${id}`, id, updatedAt);
  db.raw
    .prepare(
      `INSERT INTO factory_events (event_id, schema_version, event_type, occurred_at, source, actor, run_id)
       VALUES (?, '1', 'run_completed', ?, 'control-plane', 'system', ?)`,
    )
    .run(`evt-${id}`, updatedAt, id);
  db.raw
    .prepare(
      `INSERT INTO audit_log (id, actor, action, resource_type, resource_id, created_at)
       VALUES (?, 'operator', 'run.closed', 'run', ?, ?)`,
    )
    .run(`aud-${id}`, id, updatedAt);
};

/** The runs that still have a row in `table`. */
const runsWithRows = (db: SqliteDb, table: string): ReadonlyArray<string> =>
  db.raw
    .prepare(`SELECT DISTINCT run_id FROM ${table} ORDER BY run_id`)
    .all()
    .map((row) => String(row.run_id));

const count = (db: SqliteDb, table: string): number =>
  Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n);

const closedStatuses = ["passed", "failed", "rejected", "cancelled", "terminated", "timed_out"] as const;
const openStatuses = ["queued", "running", "waiting-human-review", "sleeping", "paused"] as const;

describe("closed-run history retention", () => {
  // @spec INV-DISPATCH-024
  it("prunes history only of runs closed longer than the retention period, never of an open run", async () => {
    const db = await Effect.runPromise(openTestDb());
    for (const status of closedStatuses) seedRun(db, `old-${status}`, status, OLD);
    for (const status of openStatuses) seedRun(db, `open-${status}`, status, OLD);
    seedRun(db, "recent-passed", "passed", RECENT);

    // Batches of two: six old closed runs take three full batches and one empty one.
    const result = await Effect.runPromise(
      pruneClosedRunHistory(db.orm, { now: NOW, retainDays: 90, batchSize: 2 }),
    );

    expect(result).toEqual({
      prunedRuns: closedStatuses.length,
      deleted: { workflow_journal: 6, workflow_signals: 6, run_activities: 6, run_spans: 6 },
    });
    const kept = [...openStatuses.map((s) => `open-${s}`), "recent-passed"].sort();
    for (const table of HISTORY_TABLES) expect(runsWithRows(db, table)).toEqual(kept);
    expect(count(db, "factory_runs")).toBe(closedStatuses.length + openStatuses.length + 1);

    // A second sweep finds nothing left to prune.
    expect(
      (await Effect.runPromise(pruneClosedRunHistory(db.orm, { now: NOW, retainDays: 90, batchSize: 2 }))).prunedRuns,
    ).toBe(0);
  });

  // @spec INV-DISPATCH-024
  it("keeps a closed run's history until it is older than the period, measured from updated_at", async () => {
    const db = await Effect.runPromise(openTestDb());
    seedRun(db, "edge", "failed", "2026-09-22T12:00:00.000Z"); // exactly 90 days before NOW

    await Effect.runPromise(pruneClosedRunHistory(db.orm, { now: NOW, retainDays: 90, batchSize: 10 }));
    expect(runsWithRows(db, "workflow_journal")).toEqual(["edge"]);

    await Effect.runPromise(
      pruneClosedRunHistory(db.orm, { now: new Date(NOW.getTime() + 1), retainDays: 90, batchSize: 10 }),
    );
    expect(runsWithRows(db, "workflow_journal")).toEqual([]);
  });

  // @spec INV-DISPATCH-106
  it("goes through the closed runs once, each batch from where the last one ended, and lets others have a turn between two", async () => {
    const db = await Effect.runPromise(openTestDb());
    // Those that have nothing left to prune are not asked about again either.
    insertRuns(db.orm, ...["a", "b", "c", "d"].map((id) => ({ id, status: "passed", created_at: OLD, updated_at: OLD })));
    for (const id of ["e", "f", "g"]) seedRun(db, id, "failed", OLD);
    const prune = pruneClosedRunHistory(db.orm, { now: NOW, retainDays: 90, batchSize: 2 });

    let turns = 0;
    let others = setImmediate(function next() {
      turns += 1;
      others = setImmediate(next);
    });
    expect((await Effect.runPromise(prune)).prunedRuns).toBe(3);
    clearImmediate(others);
    expect(turns).toBeGreaterThanOrEqual(3);

    const choices = plansOf(db.raw, () => Effect.runSync(prune)).filter((plan) => plan.includes("factory_runs") && !plan.includes("(id=?)"));
    expect(choices).toEqual(Array.from({ length: 4 }, () => "SEARCH factory_runs USING INDEX sqlite_autoindex_factory_runs_1 (id>?)"));
  });

  // @spec INV-DISPATCH-025
  it("never prunes factory_events, audit_log, spend_entries, step_usage or run_closings, and their triggers refuse every UPDATE and DELETE", async () => {
    const db = await Effect.runPromise(openTestDb());
    for (const status of closedStatuses) seedRun(db, `old-${status}`, status, OLD);
    db.raw.exec(`INSERT INTO spend_entries (id, provider_id, cost_kind, millicents, created_at) VALUES ('spd', 'p', 'billed', 7, '${OLD}')`);
    db.orm.insert(stepUsage).values(createStepUsageFactory({ run_id: "old-passed", list_price_millicents: 9, created_at: OLD })).run();
    db.orm.insert(runClosings).values(createRunClosingsFactory({ run_id: "old-passed", pass_mark: 80, closed_at: OLD })).run();

    await Effect.runPromise(pruneClosedRunHistory(db.orm, { now: NOW, retainDays: 1, batchSize: 100 }));

    expect(count(db, "workflow_journal")).toBe(0);
    expect(count(db, "factory_events")).toBe(closedStatuses.length);
    expect(count(db, "audit_log")).toBe(closedStatuses.length);
    expect(() => db.raw.exec(`UPDATE factory_events SET actor = 'x'`)).toThrow(/factory_events is immutable/);
    expect(() => db.raw.exec(`DELETE FROM factory_events`)).toThrow(/factory_events is immutable/);
    expect(() => db.raw.exec(`UPDATE audit_log SET actor = 'x'`)).toThrow(/audit_log is immutable/);
    expect(() => db.raw.exec(`DELETE FROM audit_log`)).toThrow(/audit_log is immutable/);
    expect(count(db, "factory_events")).toBe(closedStatuses.length);
    expect(count(db, "audit_log")).toBe(closedStatuses.length);
    expect(() => db.raw.exec(`UPDATE spend_entries SET millicents = 0`)).toThrow(/spend_entries is immutable/);
    expect(() => db.raw.exec(`DELETE FROM spend_entries`)).toThrow(/spend_entries is immutable/);
    expect(db.raw.prepare(`SELECT millicents FROM spend_entries`).all()).toEqual([{ millicents: 7 }]);
    expect(() => db.raw.exec(`UPDATE step_usage SET list_price_millicents = 0`)).toThrow(/step_usage is immutable/);
    expect(() => db.raw.exec(`DELETE FROM step_usage`)).toThrow(/step_usage is immutable/);
    expect(db.raw.prepare(`SELECT list_price_millicents FROM step_usage`).all()).toEqual([{ list_price_millicents: 9 }]);
    expect(() => db.raw.exec(`UPDATE run_closings SET pass_mark = 0`)).toThrow(/run_closings is immutable/);
    expect(() => db.raw.exec(`DELETE FROM run_closings`)).toThrow(/run_closings is immutable/);
    expect(db.raw.prepare(`SELECT pass_mark FROM run_closings`).all()).toEqual([{ pass_mark: 80 }]);
  });
});
