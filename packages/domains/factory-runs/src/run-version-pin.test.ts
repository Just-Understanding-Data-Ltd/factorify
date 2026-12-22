import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/node-sqlite";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { insertQueuedRootRun } from "./control-plane-runs";
import { pinFactoryDefinition, pinnedStageIds, pinRunManifest, runStageIds } from "./run-version-pin";
import { createControlPlaneRunsTable } from "./testing";

const STAGES = '[{"id":"script","kind":"generate"},{"id":"render","kind":"render"},{"kind":"note"},{"id":"publish"}]';

// factories has no control-plane Drizzle definition yet: this is its migrated DDL.
const openDb = () => {
  const raw = new DatabaseSync(":memory:");
  createControlPlaneRunsTable(raw);
  raw.exec(`CREATE TABLE factories (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, output_type TEXT NOT NULL,
    stages_json TEXT NOT NULL, default_rubric_id TEXT NOT NULL,
    approval_mode TEXT NOT NULL DEFAULT 'needs_human_approve', auto_approve_min_score REAL DEFAULT 88,
    plugin_id TEXT NOT NULL DEFAULT 'core', updated_at TEXT NOT NULL,
    payload_schema_json TEXT NOT NULL DEFAULT '[]', workflow_name TEXT, workflow_version INTEGER
  )`);
  raw
    .prepare(
      `INSERT INTO factories (id, name, version, output_type, stages_json, default_rubric_id, updated_at)
       VALUES ('f1', 'F1', '2.1.0', 'video', ?, 'rb', 'then')`,
    )
    .run(STAGES);
  return { raw, db: drizzle({ client: raw }) };
};

const manifestOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(Schema.Struct({ manifest_json: Schema.String }))(
    raw.prepare(`SELECT manifest_json FROM factory_runs WHERE id = ?`).get(runId),
  ).manifest_json;

const Pinned = Schema.fromJsonString(
  Schema.Struct({
    scheduleId: Schema.String,
    factoryVersion: Schema.String,
    stagesSha256: Schema.String,
    stageIds: Schema.Array(Schema.String),
  }),
);

describe("run version pin", () => {
  // @spec INV-DUR-006
  it("pins a new run to its factory's version, stages hash and ordered stage ids, and keeps that list after the factory changes", () => {
    const { raw, db } = openDb();
    expect(pinFactoryDefinition(db, "f1")).toEqual({
      factoryVersion: "2.1.0",
      stagesSha256: createHash("sha256").update(STAGES).digest("hex"),
      stageIds: ["script", "render", "publish"],
    });

    // Schedules and webhooks create runs through insertQueuedRootRun.
    insertQueuedRootRun(db, {
      id: "run_sched_1",
      factoryId: "f1",
      queueId: "default",
      armId: "default",
      title: "Nightly",
      inputSha256: "sha",
      priority: "normal",
      // A creator cannot supply its own pin.
      manifestJson: JSON.stringify({ scheduleId: "sch_1", stageIds: ["forged"] }),
      createdAt: "then",
    });
    expect(Schema.decodeUnknownSync(Pinned)(manifestOf(raw, "run_sched_1"))).toEqual({
      scheduleId: "sch_1",
      factoryVersion: "2.1.0",
      stagesSha256: createHash("sha256").update(STAGES).digest("hex"),
      stageIds: ["script", "render", "publish"],
    });

    raw.prepare(`UPDATE factories SET version = '3.0.0', stages_json = ? WHERE id = 'f1'`).run('[{"id":"intro"},{"id":"publish"}]');
    expect(runStageIds(db, { factory_id: "f1", manifest_json: manifestOf(raw, "run_sched_1") })).toEqual([
      "script",
      "render",
      "publish",
    ]);
    raw.prepare(`DELETE FROM factories WHERE id = 'f1'`).run();
    expect(runStageIds(db, { factory_id: "f1", manifest_json: manifestOf(raw, "run_sched_1") })).toEqual([
      "script",
      "render",
      "publish",
    ]);
    raw.close();
  });

  // @spec INV-DUR-006
  it("governs a run created before pinning by its factory's live list, and leaves a run of an unknown factory unpinned", () => {
    const { db, raw } = openDb();
    expect(pinnedStageIds("{}")).toBeUndefined();
    expect(runStageIds(db, { factory_id: "f1", manifest_json: "{}" })).toEqual(["script", "render", "publish"]);
    expect(runStageIds(db, { factory_id: "gone", manifest_json: "{}" })).toBeUndefined();
    expect(pinRunManifest(db, "gone", '{"runId":"r"}')).toBe('{"runId":"r"}');
    raw.close();
  });
});
