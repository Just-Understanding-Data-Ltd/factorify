import { createHash } from "node:crypto";
import { agentSessions, providerCredentials } from "@domains/agents/schema";
import { describe, expect, it } from "@effect/vitest";
import { PROVIDER_CATALOG } from "@factorify/provider-registry/catalog";
import { Effect } from "effect";
import { OPEN_RUN_STATUSES, openReviewGate } from "@domains/factory-runs";
import { addFactories, openWorkflowTest, type WorkflowTest } from "../../workflows/run-workflow/testing";
import { getComparison, openComparison } from "../../features/comparisons/use-cases";
import { spawnChildRun } from "../../features/runs/use-cases";
import { cancelRun } from "../../features/runs/run-control";
import { runMigrations, SCHEMA_VERSION } from "./migrations";
import type { SqliteDb } from "./sqlite";
import { failureCode, openTestDb } from "../testing";

const now = "2026-01-01T00:00:00.000Z";

it.effect("counts spend that was once recorded as 'cash' as billed", () => Effect.gen(function* () {
  const db = yield* openTestDb();
  // As such a database was: nothing guarded its spend rows yet.
  db.raw.exec(`DROP TRIGGER trg_spend_no_update`);
  db.raw
    .prepare(
      `INSERT INTO spend_entries (id, run_id, queue_id, factory_id, provider_id, cost_kind, millicents, units_json, created_at)
       VALUES ('spd_old', 'run_old', 'default', 'example-editorial', 'elevenlabs', 'cash', 700, '{}', ?)`,
    )
    .run(now);
  yield* runMigrations(db);
  expect(db.raw.prepare(`SELECT cost_kind FROM spend_entries WHERE id = 'spd_old'`).get()).toEqual({ cost_kind: "billed" });
}));

it.effect("takes the table and the indexes from an older database that nothing uses", () => Effect.gen(function* () {
  const db = yield* openTestDb();
  const names = () => db.raw.prepare(`SELECT name FROM sqlite_schema ORDER BY name`).all().map(({ name }) => name);
  const needed = names();
  db.raw.exec(`
    CREATE TABLE worker_heartbeats (id TEXT PRIMARY KEY, worker_id TEXT NOT NULL, recorded_at TEXT NOT NULL);
    CREATE INDEX idx_worker_hb ON worker_heartbeats(worker_id, recorded_at DESC);
    INSERT INTO worker_heartbeats VALUES ('hb', 'w1', 'then');
    CREATE INDEX idx_runs_factory ON factory_runs(factory_id, created_at DESC);
    CREATE INDEX idx_comparisons_a ON run_comparisons(a_run_id);
    CREATE INDEX idx_sessions_native ON agent_sessions(protocol, native_session_id);
    CREATE INDEX idx_enrichments_factory ON run_enrichments(factory_id, updated_at DESC);
    CREATE INDEX idx_approvals_pending_run ON approval_gates(run_id) WHERE status = 'pending';
  `);
  yield* runMigrations(db);
  expect(names()).toEqual(needed);
}));

describe("a database from before the Agent Client Protocol providers", () => {
  // Antigravity's rows say "acp" there. Left so, its sessions and settings would belong to no provider.
  it.effect("has its Antigravity rows renamed, once, with all else left as it was", () => Effect.gen(function* () {
    const db = yield* openTestDb();
    db.orm
      .insert(providerCredentials)
      .values([
        { provider_id: "agy", display_name: "My Antigravity", protocol: "acp", home_path: "/srv/agy", is_builtin: true, updated_at: now },
        { provider_id: "codex", display_name: "Codex", protocol: "codex-app-server", updated_at: now },
      ])
      .run();
    db.orm
      .insert(agentSessions)
      .values({ session_id: "s1", protocol: "acp", provider_id: "agy", native_session_id: "agy-conv-1", status: "active", created_at: now, updated_at: now })
      .run();

    const read = () => ({
      providers: db.orm.select().from(providerCredentials).all(),
      sessions: db.orm.select().from(agentSessions).all(),
    });
    yield* runMigrations(db);
    const migrated = read();
    expect(migrated.providers.map(({ provider_id, protocol }) => [provider_id, protocol])).toEqual([
      ["agy", "agy-stream-json"],
      ["codex", "codex-app-server"],
    ]);
    expect(migrated.providers[0]).toMatchObject({ display_name: "My Antigravity", home_path: "/srv/agy", updated_at: now });
    expect(migrated.sessions).toMatchObject([{ protocol: "agy-stream-json", native_session_id: "agy-conv-1", updated_at: now }]);
    expect(PROVIDER_CATALOG.find(({ protocol }) => protocol === migrated.sessions[0]?.protocol)?.id).toBe("agy");

    yield* runMigrations(db);
    expect(read()).toEqual(migrated);
  }));
});

// An older program is kept from a database by this number alone. When this fails, a column changed:
// raise SCHEMA_VERSION, unless its number has not been released yet, and put both here.
// @spec INV-DUR-035
it.effect("has another SCHEMA_VERSION when the tables have other columns", () => Effect.gen(function* () {
  const db = yield* openTestDb();
  const columns = db.raw
    .prepare(`SELECT t.name || '.' || c.name AS col FROM sqlite_master t, pragma_table_info(t.name) c WHERE t.type = 'table' ORDER BY col`)
    .all()
    .map((row) => String(row["col"]));
  expect([SCHEMA_VERSION, createHash("sha256").update(columns.join()).digest("hex").slice(0, 12)]).toEqual([8, "474bb749aa0d"]);
}));

// @spec INV-DISPATCH-118
it.effect("gives a database from before workspaces the column and its index, and leaves its runs, schedules and webhooks in none", () => Effect.gen(function* () {
  const db = yield* openTestDb();
  yield* addFactories(db, "old");
  const TABLES = ["factory_runs", "workflow_schedules", "webhook_triggers"];
  const withColumn = () => TABLES.filter((table) => db.raw.prepare(`SELECT name FROM pragma_table_info(?) WHERE name = 'workspace_id'`).all(table).length === 1);
  const indexes = () => db.raw.prepare(`SELECT name FROM pragma_index_list('factory_runs') WHERE name = 'idx_runs_workspace'`).all().length;
  expect([withColumn(), indexes()]).toEqual([TABLES, 1]);
  // As such a database was.
  db.raw.exec(`DROP INDEX idx_runs_workspace; DROP INDEX idx_runs_workspace_status; ${TABLES.map((table) => `ALTER TABLE ${table} DROP COLUMN workspace_id;`).join(" ")}`);
  db.raw
    .prepare(`INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, created_at, updated_at) VALUES ('run_old', 'old', 'default', 'Old', 'sha', '{}', 'passed', ?, ?)`)
    .run(now, now);
  expect([withColumn(), indexes()]).toEqual([[], 0]);

  yield* runMigrations(db);
  expect([withColumn(), indexes()]).toEqual([TABLES, 1]);
  expect(db.raw.prepare(`SELECT workspace_id FROM factory_runs WHERE id = 'run_old'`).get()).toEqual({ workspace_id: null });
  // The runs of a workspace are found by it, the newest first, without reading the others.
  const plan = db.raw.prepare(`EXPLAIN QUERY PLAN SELECT id FROM factory_runs WHERE workspace_id = 'north' ORDER BY created_at DESC, id DESC LIMIT 10`).all().map((row) => String(row["detail"]));
  expect(plan).toEqual(["SEARCH factory_runs USING COVERING INDEX idx_runs_workspace (workspace_id=?)"]);
  // Once more changes nothing.
  yield* runMigrations(db);
  expect([withColumn(), indexes()]).toEqual([TABLES, 1]);
}));

// @spec INV-DISPATCH-120
it.effect("gives a database of version 7 the tables of budgets and outbound webhooks, empty, so that its workspaces have no limit and nobody is told of its old runs", () => Effect.gen(function* () {
  const db = yield* openTestDb();
  yield* addFactories(db, "old");
  const NEW = ["workspace_budgets", "outbound_webhooks", "outbound_webhook_deliveries", "outbound_webhook_cursor"];
  const tables = () => NEW.filter((table) => db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).all(table).length === 1);
  const version = () => db.raw.prepare(`PRAGMA user_version`).get();
  expect([tables(), version()]).toEqual([NEW, { user_version: 8 }]);
  // As such a database was: with a run of a workspace and what it cost, and none of the four.
  db.raw.exec(`${NEW.map((table) => `DROP TABLE ${table};`).join(" ")} PRAGMA user_version = 7`);
  db.raw
    .prepare(`INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, workspace_id, cost_millicents, created_at, updated_at) VALUES ('run_old', 'old', 'default', 'Old', 'sha', '{}', 'passed', 'north', 250000, ?, ?)`)
    .run(now, now);
  expect([tables(), version()]).toEqual([[], { user_version: 7 }]);

  yield* runMigrations(db);
  expect([tables(), version()]).toEqual([NEW, { user_version: 8 }]);
  for (const table of NEW) expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
  expect(db.raw.prepare(`SELECT status, workspace_id, cost_millicents FROM factory_runs WHERE id = 'run_old'`).get()).toEqual({ status: "passed", workspace_id: "north", cost_millicents: 250_000 });
  // One delivery of an event to a webhook, whatever is asked for twice.
  expect(db.raw.prepare(`SELECT name FROM pragma_index_list('outbound_webhook_deliveries') WHERE "unique" = 1 AND origin = 'c'`).all()).toHaveLength(1);
  // Once more changes nothing.
  yield* runMigrations(db);
  expect([tables(), version()]).toEqual([NEW, { user_version: 8 }]);
}));

// @spec INV-DISPATCH-120
it.effect("says of what a database of version 7 was billed which workspace it was for, so that its month counts what was spent before the upgrade", () => Effect.gen(function* () {
  const db = yield* openTestDb();
  yield* addFactories(db, "old");
  const column = () => db.raw.prepare(`SELECT name FROM pragma_table_info('spend_entries') WHERE name = 'workspace_id'`).all().length;
  const entries = () => db.raw.prepare(`SELECT id, workspace_id FROM spend_entries ORDER BY id`).all();
  // As such a database was: its ledger knew runs, and its runs their workspaces.
  db.raw.exec(`DROP INDEX idx_spend_workspace; ALTER TABLE spend_entries DROP COLUMN workspace_id; PRAGMA user_version = 7`);
  const run = db.raw.prepare(
    `INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, workspace_id, created_at, updated_at) VALUES (?, 'old', 'default', 'Old', ?, '{}', 'passed', ?, ?, ?)`,
  );
  const entry = db.raw.prepare(
    `INSERT INTO spend_entries (id, run_id, queue_id, factory_id, provider_id, cost_kind, millicents, units_json, created_at) VALUES (?, ?, 'default', 'old', 'p', 'billed', 700, '{}', ?)`,
  );
  run.run("run_north", "a", "north", now, now);
  run.run("run_none", "b", null, now, now);
  for (const [id, runId] of [["spd_1", "run_north"], ["spd_2", "run_north"], ["spd_3", "run_none"], ["spd_4", "run_gone"]] as const) entry.run(id, runId, now);
  expect(column()).toBe(0);

  yield* runMigrations(db);
  const told = [
    { id: "spd_1", workspace_id: "north" },
    { id: "spd_2", workspace_id: "north" },
    { id: "spd_3", workspace_id: null },
    { id: "spd_4", workspace_id: null },
  ];
  expect([column(), entries()]).toEqual([1, told]);
  // The ledger is as closed as before: what it holds is neither changed nor taken away.
  expect(() => db.raw.exec(`UPDATE spend_entries SET millicents = 1 WHERE id = 'spd_1'`)).toThrow(/append-only|immutable|may not|cannot/i);
  expect(() => db.raw.exec(`DELETE FROM spend_entries WHERE id = 'spd_1'`)).toThrow(/append-only|immutable|may not|cannot/i);
  // What a workspace paid in a month is found by the workspace and the time, without reading the ledger of the others,
  // and its running runs by the workspace and the status.
  const plan = (sql: string) => db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row["detail"]));
  expect(plan(`SELECT SUM(millicents) FROM spend_entries WHERE workspace_id = 'north' AND created_at >= 'a' AND created_at < 'b' AND cost_kind = 'billed'`)).toEqual([
    "SEARCH spend_entries USING COVERING INDEX idx_spend_workspace (workspace_id=? AND cost_kind=? AND created_at>? AND created_at<?)",
  ]);
  expect(plan(`SELECT COUNT(*) FROM factory_runs WHERE workspace_id = 'north' AND status = 'running'`)).toEqual([
    "SEARCH factory_runs USING COVERING INDEX idx_runs_workspace_status (workspace_id=? AND status=?)",
  ]);
  // Once more changes nothing.
  yield* runMigrations(db);
  expect([column(), entries()]).toEqual([1, told]);
}));

// @spec INV-DISPATCH-123
it.effect("starts no run of an upgraded database's workspace differently, and tells a new webhook nothing of what happened before the upgrade", () => Effect.gen(function* () {
  const t = yield* openWorkflowTest();
  const { db, deps } = t;
  // What a control plane of version 7 left behind: a run of a workspace that passed, in the log.
  yield* deps.queueAndon.pushBatch("default", { factoryId: "fac", armId: "auto", workspaceId: "north", items: [{ runId: "old", title: "Old", payloadJson: "{}" }] });
  yield* (yield* t.take("old")).finish();
  db.raw.exec(`DROP TABLE workspace_budgets; DROP TABLE outbound_webhooks; DROP TABLE outbound_webhook_deliveries; DROP TABLE outbound_webhook_cursor; PRAGMA user_version = 7`);
  yield* runMigrations(db);

  expect((yield* deps.queueAndon.pushBatch("default", { factoryId: "fac", armId: "auto", workspaceId: "north", items: [{ runId: "new", title: "New", payloadJson: "{}" }] })).enqueued).toEqual(["new"]);
  expect(yield* deps.outboundWebhooks.enqueue(new Date())).toEqual([]);
  yield* deps.outboundWebhooks.create({ name: "Product", url: "https://hooks.example.com/f", events: ["run.completed"] }, new Date().toISOString());
  expect(yield* deps.outboundWebhooks.enqueue(new Date())).toEqual([]);
  yield* (yield* t.take("new")).finish();
  expect(yield* deps.outboundWebhooks.enqueue(new Date())).toHaveLength(1);
  expect(db.raw.prepare(`SELECT event_type FROM outbound_webhook_deliveries`).all()).toEqual([{ event_type: "run.completed" }]);
}));

// @spec INV-WF-041
it.effect("gives a run that passed before its arm's reward was kept with it what it had earned", () => Effect.gen(function* () {
  const t = yield* openWorkflowTest();
  const add = t.db.raw.prepare(
    `INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, rubric_score, published_at, created_at, updated_at)
     VALUES (?, 'fac', 'default', 'T', ?, '{}', ?, ?, ?, 'then', 'then')`,
  );
  for (const [id, status, score, publishedAt] of [
    ["scored", "passed", 85, now],
    ["unscored", "passed", null, now],
    ["by-hand", "passed", 85, null],
    ["failed", "failed", 40, null],
  ] as const) add.run(id, id, status, score, publishedAt);
  const rewards = () => t.db.raw.prepare(`SELECT id, arm_reward FROM factory_runs ORDER BY rowid`).all().map((row) => [row["id"], row["arm_reward"]]);
  yield* runMigrations(t.db);
  const earned = [["scored", 0.85], ["unscored", 1], ["by-hand", null], ["failed", null]];
  expect(rewards()).toEqual(earned);
  yield* runMigrations(t.db);
  expect(rewards()).toEqual(earned);
}));

it.live("keeps a comparison from before the attempts were noted with it, unless a run has gone on since", () => Effect.gen(function* () {
  const t = yield* openWorkflowTest();
  for (const id of ["stays", "goes-on", "beside"]) {
    yield* t.push(id);
    yield* (yield* t.take(id)).finish();
  }
  const open = (withRunId: string) => Effect.map(openComparison.run(t.deps, { runId: "stays", withRunId }), ({ comparisonId }) => comparisonId);
  const kept = yield* open("beside");
  const outdated = yield* open("goes-on");
  yield* Effect.sleep(3);
  yield* t.resume("goes-on");
  yield* (yield* t.take("goes-on")).finish();
  t.db.raw.exec("UPDATE run_comparisons SET a_attempts = NULL, b_attempts = NULL");

  yield* runMigrations(t.db);

  const read = (comparisonId: string) => failureCode(getComparison.run(t.deps, { comparisonId }));
  expect([yield* read(kept), yield* read(outdated)]).toEqual(["succeeded", "conflict"]);
}));

/** Put a database back to how it was when factories were lists of stages. */
const asBeforeWorkflows = (db: SqliteDb): void =>
  db.raw.exec(`
    ALTER TABLE factories RENAME TO factories_now;
    CREATE TABLE factories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      output_type TEXT NOT NULL,
      stages_json TEXT NOT NULL,
      default_rubric_id TEXT NOT NULL,
      approval_mode TEXT NOT NULL DEFAULT 'needs_human_approve',
      auto_approve_min_score REAL DEFAULT 88,
      plugin_id TEXT NOT NULL DEFAULT 'core',
      updated_at TEXT NOT NULL
    );
    INSERT INTO factories (id, name, version, output_type, stages_json, default_rubric_id, updated_at)
      SELECT id, name, version, output_type, '[{"id":"script","kind":"agent"},{"id":"review","kind":"human"}]', default_rubric_id, updated_at FROM factories_now;
    DROP TABLE factories_now;
  `);

const factoryColumns = (db: SqliteDb) => db.raw.prepare(`SELECT name FROM pragma_table_info('factories')`).all().map((row) => row["name"]);

/** Every row of every table. */
const everything = (db: SqliteDb) =>
  Object.fromEntries(
    db.raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
      .all()
      .map(({ name }) => [String(name), db.raw.prepare(`SELECT * FROM "${String(name)}"`).all()]),
  );

/** Everything the database says of one run. */
const allOf = (db: SqliteDb, runId: string) => [
  db.raw.prepare(`SELECT * FROM factory_runs WHERE id = ?`).get(runId),
  ...["run_activities", "workflow_journal", "workflow_signals", "approval_gates", "factory_events", "spend_entries"].map((table) =>
    db.raw.prepare(`SELECT * FROM ${table} WHERE run_id = ? ORDER BY rowid`).all(runId),
  ),
];

const madeOfStages = (t: WorkflowTest, runId: string, manifest = '{"stagePlan":[{"id":"script","kind":"agent"}]}') =>
  t.db.raw.prepare(`UPDATE factory_runs SET manifest_json = ?, current_stage = 'script' WHERE id = ?`).run(manifest, runId);

const inStatus = (t: WorkflowTest, runId: string, status: string) => t.db.raw.prepare(`UPDATE factory_runs SET status = ? WHERE id = ?`).run(status, runId);

const statusOf = (t: WorkflowTest, table: "approval_gates" | "workflow_signals" | "run_activities", runId: string) =>
  t.db.raw.prepare(`SELECT status FROM ${table} WHERE run_id = ? ORDER BY rowid`).all(runId).map((row) => row["status"]);

describe("a database with factories and runs made of stages", () => {
  it.effect("has the open stage runs ended and the column dropped, once, with all else left as it was", () => Effect.gen(function* () {
    const t = yield* openWorkflowTest();
    yield* addFactories(t.db, "old");

    // Typed runs: one queued, one under way, one finished.
    yield* t.push("typed-running");
    const typed = yield* t.take("typed-running");
    yield* typed.step("write", "draft");
    yield* t.push("typed-done");
    yield* (yield* t.take("typed-done")).finish();
    // A typed run that waits on a child made of stages.
    yield* t.push("typed-parent");
    const parent = yield* t.take("typed-parent");
    yield* parent.ask({ kind: "child", name: "part", factoryId: "old", title: "Part", input: {} });
    const childId = (yield* t.entries("typed-parent"))[0]?.childRunId ?? "";
    madeOfStages(t, childId);
    expect(yield* parent.waitFor("part")).toBe("sleeping");
    yield* t.push("typed-queued");
    inStatus(t, "typed-queued", "paused");

    // Runs of stages: a finished one, one a worker holds, and one in each other open status.
    yield* t.push("stage-done", "old");
    yield* (yield* t.take("stage-done")).finish();
    madeOfStages(t, "stage-done");
    yield* t.push("stage-running", "old");
    inStatus(t, childId, "paused");
    yield* t.take("stage-running");
    madeOfStages(t, "stage-running");
    yield* cancelRun.run(t.deps, { runId: "stage-running", actor: "alice", reason: "stop" });
    for (const status of OPEN_RUN_STATUSES.filter((open) => open !== "running")) {
      yield* t.push(`stage-${status}`, "old");
      // The oldest runs name no stages: their factory's list was read each time.
      madeOfStages(t, `stage-${status}`, status === "queued" ? "{}" : undefined);
    }
    openReviewGate(t.db.orm, { runId: "stage-waiting-human-review", factoryId: "old", gateId: "review", reason: "Read it", at: now });
    // A run of stages with a child of its own.
    const { childRunId: grandchild } = yield* spawnChildRun.run(t.deps, { parentRunId: "stage-paused", parentStageId: "script", factoryId: "old", title: "C", payloadJson: "{}" });
    madeOfStages(t, grandchild);
    for (const status of OPEN_RUN_STATUSES.filter((open) => open !== "running")) inStatus(t, `stage-${status}`, status);
    asBeforeWorkflows(t.db);

    const kept = ["typed-running", "typed-done", "typed-queued", "stage-done"];
    const before = kept.map((id) => allOf(t.db, id));
    const factoriesBefore = t.db.raw.prepare(`SELECT id FROM factories ORDER BY id`).all();
    yield* runMigrations(t.db);

    expect(factoryColumns(t.db)).not.toContain("stages_json");
    expect(factoryColumns(t.db)).toContain("workflow_name");
    expect(t.db.raw.prepare(`SELECT id FROM factories ORDER BY id`).all()).toEqual(factoriesBefore);
    expect(kept.map((id) => allOf(t.db, id))).toEqual(before);

    const ended = [...OPEN_RUN_STATUSES.map((status) => `stage-${status}`), childId, grandchild];
    for (const id of ended) {
      expect(t.runRow(id), id).toMatchObject({ status: "failed", leased_by_worker: null, not_before: null });
      expect(t.runRow(id).last_error, id).toContain("made of stages");
      expect(t.eventsOf(id, "run_failed"), id).toMatchObject([{ reason: "stages_removed", errorSignature: "stages_removed" }]);
      expect(statusOf(t, "run_activities", id), id).not.toContain("running");
      expect(statusOf(t, "workflow_signals", id), id).not.toContain("waiting");
      expect(statusOf(t, "approval_gates", id), id).not.toContain("pending");
    }
    expect(statusOf(t, "approval_gates", "stage-waiting-human-review")).toEqual(["superseded"]);
    expect(t.db.raw.prepare(`SELECT status, output_json FROM run_activities WHERE run_id = 'stage-running'`).all()).toMatchObject([
      { status: "failed", output_json: '{"outcome":"failed"}' },
    ]);

    // Starting again finds nothing left to do.
    const once = everything(t.db);
    yield* runMigrations(t.db);
    expect(everything(t.db)).toEqual(once);

    // The typed run that was under way goes on, and the one that waited is told how its child ended.
    expect((yield* typed.open()).finished).toMatchObject([{ name: "write" }]);
    expect(yield* typed.finish()).toBe("passed");
    const again = yield* t.take("typed-parent");
    expect(yield* again.ask({ kind: "child", name: "part", factoryId: "old", title: "Part", input: {} })).toMatchObject({
      state: "ready",
      outcome: { ok: false, error: { signature: "stages_removed" } },
    });
  }));

  it.effect("ends no run when it never had stages", () => Effect.gen(function* () {
    const t = yield* openWorkflowTest();
    yield* t.push("r1");
    madeOfStages(t, "r1", "{}");
    const before = everything(t.db);
    yield* runMigrations(t.db);
    expect(everything(t.db)).toEqual(before);
  }));
});
