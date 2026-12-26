import type { DatabaseSync } from "node:sqlite";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { insertQueuedRootRun } from "./control-plane-runs";
import { plannedAgentsIn } from "./run-answers-schema";
import { factoryCalled, factoryRefusal, madeWith, pinnedWorkflow, pinRunManifest } from "./run-version-pin";
import { openDurableWorkflowDb } from "./testing";

const openDb = () => {
  const opened = openDurableWorkflowDb();
  opened.raw.exec(`INSERT INTO factories (id, version, workflow_name, workflow_version)
    VALUES ('f1', '2.1.0', 'article', 1), ('old', '1.0.0', NULL, NULL)`);
  return opened;
};

const manifestOf = (raw: DatabaseSync, runId: string) =>
  Schema.decodeUnknownSync(Schema.Struct({ manifest_json: Schema.String }))(
    raw.prepare(`SELECT manifest_json FROM factory_runs WHERE id = ?`).get(runId),
  ).manifest_json;

const Manifest = Schema.fromJsonString(Schema.JsonObject);

describe("run version pin", () => {
  // @spec INV-DUR-006
  it("pins a new run to its factory's version and workflow, over any the creator supplies, and keeps them after the factory changes", () => {
    const { raw, db } = openDb();
    // Schedules and webhooks create runs through insertQueuedRootRun.
    insertQueuedRootRun(db, {
      id: "run_sched_1",
      factoryId: "f1",
      queueId: "default",
      armId: "default",
      title: "Nightly",
      inputSha256: "sha",
      priority: "normal",
      manifestJson: JSON.stringify({ scheduleId: "sch_1", factoryVersion: "0", workflow: { name: "forged", version: 9 } }),
      createdAt: "then",
    });
    const pinned = { scheduleId: "sch_1", factoryVersion: "2.1.0", workflow: { name: "article", version: 1 }, rubric: { id: null, version: null, passMark: 85, criteriaJson: null } };
    expect(Schema.decodeUnknownSync(Manifest)(manifestOf(raw, "run_sched_1"))).toEqual(pinned);

    raw.exec(`UPDATE factories SET version = '3.0.0', workflow_version = 2 WHERE id = 'f1'`);
    expect(pinnedWorkflow(manifestOf(raw, "run_sched_1"))).toEqual(pinned.workflow);
    expect(pinnedWorkflow(pinRunManifest(db, "f1", "{}"))).toEqual({ name: "article", version: 2 });
    raw.exec(`DELETE FROM factories WHERE id = 'f1'`);
    expect(pinnedWorkflow(manifestOf(raw, "run_sched_1"))).toEqual(pinned.workflow);
  });

  // @spec INV-DUR-006
  it("keeps the rubric it was created with, 85 and no criteria when its factory has none, over any the creator supplies", () => {
    const { raw, db } = openDb();
    raw.exec(`INSERT INTO rubrics (id, version, pass_threshold, criteria_json) VALUES ('rb72', '3', 72.5, '["clear"]');
      INSERT INTO factories (id, default_rubric_id) VALUES ('judged', 'rb72'), ('unjudged', 'gone')`);
    const rubricOf = (factoryId: string) => Schema.decodeUnknownSync(Manifest)(pinRunManifest(db, factoryId, '{"rubric":{"passMark":1}}'))["rubric"];
    expect(rubricOf("judged")).toEqual({ id: "rb72", version: "3", passMark: 72.5, criteriaJson: '["clear"]' });
    expect(rubricOf("unjudged")).toEqual({ id: null, version: null, passMark: 85, criteriaJson: null });
    expect(rubricOf("nowhere")).toBeUndefined();
  });

  // @spec INV-WF-170
  it("keeps with a new run the model of each of its agents under its arm, with the fallbacks, over any the creator supplies", () => {
    const { raw, db } = openDb();
    const [opus, gemini] = [{ instanceId: "claude", model: "opus" }, { instanceId: "agy", model: "gemini" }];
    raw.prepare("UPDATE factories SET agents_json = ? WHERE id = 'f1'").run(JSON.stringify([{ name: "writer" }, { name: "critic", ...opus, fallbacks: [gemini] }]));
    const agentsUnder = (factoryId: string, config: Schema.JsonObject) => plannedAgentsIn(pinRunManifest(db, factoryId, JSON.stringify({ config, agents: [{ instanceId: "forged" }] })));
    expect(agentsUnder("f1", { provider: "claude", model: "sonnet", reasoning: "high" })).toEqual([
      { agent: "writer", instanceId: "claude", model: "sonnet", reasoning: "high" },
      { agent: "critic", ...opus, reasoning: "high", fallbacks: [gemini] },
    ]);
    expect(agentsUnder("f1", { agents: { critic: gemini } })).toEqual([{ agent: "writer", instanceId: "claude" }, { agent: "critic", ...gemini }]);
    // A factory that names no agents may have none, unless its arm says which model answers.
    expect(agentsUnder("old", { provider: "agy", model: "gemini", fallbacks: [opus] })).toEqual([{ ...gemini, fallbacks: [opus] }]);
    expect(agentsUnder("old", {})).toEqual([]);
    expect(agentsUnder("f1", { provider: 7 })).toEqual([]);
  });

  // @spec INV-DUR-006
  it("says why a factory cannot run, naming it, and pins no workflow a creator made up for one", () => {
    const { db } = openDb();
    expect(factoryRefusal(db, "f1")).toBeUndefined();
    expect(factoryRefusal(db, "old")).toContain('"old" has no workflow');
    expect(factoryRefusal(db, "gone")).toContain('no factory "gone"');
    const forged = JSON.stringify({ workflow: { name: "forged", version: 9 } });
    expect(pinnedWorkflow(pinRunManifest(db, "old", forged))).toBeUndefined();
    expect(pinnedWorkflow(pinRunManifest(db, "gone", forged))).toBeUndefined();
  });

  // @spec INV-WF-164
  it("finds a factory by its id, or else by the workflow that it alone carries out", () => {
    const { raw, db } = openDb();
    expect(factoryCalled(db, "f1")).toBe("f1");
    expect(factoryCalled(db, "article")).toBe("f1");
    expect(factoryCalled(db, "gone")).toBe("gone");
    raw.exec(`INSERT INTO factories (id, version, workflow_name, workflow_version) VALUES ('f2', '1.0.0', 'article', 1)`);
    expect(factoryCalled(db, "article")).toBe("article");
    expect(factoryRefusal(db, "article")).toBe('There is no factory "article", and more than one carries out the workflow of that name: "f1", "f2". Say which one');
    raw.exec(`INSERT INTO factories (id, version, workflow_name, workflow_version) VALUES ('article', '1.0.0', 'other', 1)`);
    expect(factoryCalled(db, "article")).toBe("article");
    expect(factoryRefusal(db, "article")).toBeUndefined();
  });

  it("reads the arm's settings and the factory's version, and none where a manifest has none or cannot be read", () => {
    expect(madeWith('{"config":{"tone":"dry"},"factoryVersion":"2"}')).toEqual({ settings: { tone: "dry" }, version: "2" });
    for (const manifest of ['{"title":"x"}', "", "not json"]) expect(madeWith(manifest), manifest).toEqual({ settings: {}, version: null });
  });
});
