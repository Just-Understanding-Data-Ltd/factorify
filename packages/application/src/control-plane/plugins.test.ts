import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { makeAnnotationViews } from "@tx-agent-kit/annotations";
import { controlPlaneSchema } from "./db/schema";
import { runMigrations } from "./db/migrations";
import { openSqliteDb } from "./db/sqlite";
import { importPluginFiles } from "./plugin-files";
import { checkVerticalPlugin, loadVerticalPluginsFromDir } from "./plugins";
import { defaultAnnotationViewConfig } from "./schemas";

const { annotationViews } = controlPlaneSchema;

const storedView = (db: Parameters<typeof loadVerticalPluginsFromDir>[0], factoryId: string) =>
  db.orm.select().from(annotationViews).where(eq(annotationViews.factory_id, factoryId)).get();

const StoredPreset = Schema.fromJsonString(Schema.Struct({ presetName: Schema.String }));

const dirs: Array<string> = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// A misplaced bracket in a vertical nested a whole factory inside the previous factory's
// verdictActions. The loader never checked plugin shape, so it stored the broken view and the
// nested factory silently never existed.
const VERTICAL = `export const plugin = {
  id: "broken-vertical",
  name: "Broken",
  version: "1.0.0",
  rubrics: [{ id: "rb", name: "Rubric", version: "1", passThreshold: 80, criteriaJson: "[]" }],
  factories: [
    {
      id: "fac-ok",
      name: "Factory",
      version: "1",
      outputType: "video/mp4",
      workflow: { name: "film", version: 1 },
      defaultRubricId: "rb",
      approvalMode: "needs_human_approve",
      defaultAnnotationView: {
        verdictActions: [
          { id: "good", label: "Good", hotkey: "G", tone: "positive", workflowDecision: "approved" },
          { id: "fac-nested", name: "Nested", version: "1", outputType: "video/mp4", workflow: { name: "film", version: 1 } },
        ],
      },
    },
  ],
  arms: [
    { id: "arm-ok", factoryId: "fac-ok", slug: "ok", status: "active", configJson: "{}" },
    { id: "arm-bad", factoryId: "fac-ok", slug: "bad", status: "sometimes", configJson: "{}" },
  ],
};
`;

describe("vertical plugin loading", () => {
  it("skips an arm that sets an agent its factory does not declare", async () => {
    const root = mkdtempSync(join(tmpdir(), "factorify-verticals-"));
    dirs.push(root);
    const arm = (slug: string, agent: string) => ({ id: slug, factoryId: "f", slug, status: "active", configJson: JSON.stringify({ agents: { [agent]: { reasoning: "low" } } }) });
    const plugin = {
      id: "v",
      name: "V",
      version: "1",
      rubrics: [],
      factories: [{ id: "f", name: "F", version: "1", outputType: "text/markdown", workflow: { name: "w", version: 1 }, agents: [{ name: "writer" }], defaultRubricId: "rb", approvalMode: "auto_approve" }],
      arms: [arm("good", "writer"), arm("typo", "writter")],
    };
    mkdirSync(join(root, "v"));
    writeFileSync(join(root, "v", "index.mjs"), `export default ${JSON.stringify(plugin)}`);
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    await Effect.runPromise(runMigrations(db));
    const [loaded] = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));
    expect(loaded?.warnings).toEqual([expect.stringMatching(/arm typo was skipped: .*"writter"/)]);
    expect(db.raw.prepare(`SELECT id FROM bandit_arms`).all()).toMatchObject([{ id: "good" }]);
    await Effect.runPromise(db.close());
  });

  it("keeps a factory whose `improve` cannot be used, without it, and says why", () => {
    const factory = (id: string, improve: object) => ({ id, name: id, version: "1", outputType: "text/markdown", workflow: { name: "w", version: 1 }, agents: [{ name: "writer" }], defaultRubricId: "rb", approvalMode: "auto_approve", improve });
    const factories = [factory("good", { agents: ["writer"] }), factory("typo", { agents: ["writer", "writter"] }), factory("broken", { agents: "writer" })];
    const { plugin, warnings } = checkVerticalPlugin("v/index.ts", { id: "v", name: "V", version: "1", rubrics: [], arms: [], factories });
    expect(plugin?.factories.map(({ id, improve }) => [id, improve])).toEqual([["good", { agents: ["writer"] }], ["typo", undefined], ["broken", undefined]]);
    expect(warnings).toEqual([
      expect.stringMatching(/factory typo .*improve.*"writter".*Its agents: writer/),
      expect.stringMatching(/factory broken .*improve/),
    ]);
  });

  it("loads a vertical through a link, as a linked worktree has them", async () => {
    const [root, elsewhere] = ["factorify-verticals-", "factorify-shared-"].map((prefix) => mkdtempSync(join(tmpdir(), prefix)));
    if (root === undefined || elsewhere === undefined) throw new Error("no temp folder");
    dirs.push(root, elsewhere);
    writeFileSync(join(elsewhere, "index.ts"), VERTICAL);
    symlinkSync(elsewhere, join(root, "linked"), "dir");
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    await Effect.runPromise(runMigrations(db));
    expect((await Effect.runPromise(loadVerticalPluginsFromDir(db, root))).map((entry) => entry.pluginId)).toEqual(["broken-vertical"]);
    await Effect.runPromise(db.close());
  });

  it("loads the valid parts of a vertical and warns about the broken ones", async () => {
    const root = mkdtempSync(join(tmpdir(), "factorify-verticals-"));
    dirs.push(root);
    mkdirSync(join(root, "broken"));
    writeFileSync(join(root, "broken", "index.mjs"), VERTICAL);
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    await Effect.runPromise(runMigrations(db));

    const loaded = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));

    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.factoriesCount).toBe(1);
    const warnings = loaded[0]?.warnings ?? [];
    expect(warnings.some((w) => w.includes("fac-ok") && w.includes("defaultAnnotationView"))).toBe(true);
    expect(warnings.some((w) => w.includes("arm-bad"))).toBe(true);

    const view = storedView(db, "fac-ok");
    expect(view?.config_json).toBe(JSON.stringify(defaultAnnotationViewConfig("fac-ok")));
    const arms = db.raw.prepare(`SELECT id FROM bandit_arms WHERE factory_id = 'fac-ok' ORDER BY id`).all();
    expect(arms.map((a) => String(a["id"]))).toEqual(["arm-ok"]);
    await Effect.runPromise(db.close());
  });
  // A syntax error in one vertical failed the import, which failed loadVerticalPluginsFromDir
  // and so the whole control plane refused to start (a crash loop under systemd), taking every
  // other vertical down with it. A shape-broken vertical was already only a warning.
  // Earlier versions are code that only workers use, and code need not fit into JSON.
  it("takes no notice of a factory's earlier workflows", () => {
    const earlier: { name: string; version: number; self?: object } = { name: "article", version: 1 };
    earlier.self = earlier;
    const factory = { id: "news", name: "News", version: "1", outputType: "text/markdown", workflow: { name: "article", version: 2 }, defaultRubricId: "rb", approvalMode: "needs_human_approve" };
    const { plugin, warnings } = checkVerticalPlugin("news", { id: "p", name: "P", version: "1", rubrics: [], arms: [], factories: [{ ...factory, previousWorkflows: [earlier] }] });
    expect(warnings).toEqual([]);
    expect(plugin?.factories).toEqual([factory]);
  });

  it("skips a factory without a workflow, says why, and keeps the others", () => {
    const factory = { id: "news", name: "News", version: "1", outputType: "text/markdown", workflow: { name: "article", version: 1 }, defaultRubricId: "rb", approvalMode: "needs_human_approve" };
    const { workflow: _, ...old } = { ...factory, id: "old" };
    const { plugin, warnings } = checkVerticalPlugin("news", { id: "p", name: "P", version: "1", rubrics: [], arms: [], factories: [old, factory] });
    expect(plugin?.factories.map(({ id }) => id)).toEqual(["news"]);
    expect(warnings).toEqual([expect.stringContaining("factory old has no workflow, so nothing could carry out its runs, and was skipped")]);
  });

  // @spec INV-WF-045
  it("keeps a factory whose reward makes no sense, without it, and says why", () => {
    const factory = { id: "news", name: "News", version: "1", outputType: "text/markdown", workflow: { name: "article", version: 1 }, defaultRubricId: "rb", approvalMode: "needs_human_approve" };
    const checked = (reward: object) => checkVerticalPlugin("news", { id: "p", name: "P", version: "1", rubrics: [], arms: [], factories: [{ ...factory, reward }] });
    const term = { metric: "views", weight: 1 };
    const sound = { scoreWeight: 0, metrics: [{ ...term, hitAt: 100, afterHours: { from: 24, to: 24 } }] };
    expect(checked(sound).plugin?.factories).toEqual([{ ...factory, reward: sound }]);
    expect(checked(sound).warnings).toEqual([]);
    for (const [reward, why] of [
      [{ scoreWeight: 0, metrics: [] }, "Nothing counts"],
      [{ scoreWeight: -1, metrics: [term] }, "scoreWeight"],
      [{ scoreWeight: 1, metrics: [{ ...term, weight: 0 }] }, "weight"],
      [{ scoreWeight: 1, metrics: [{ ...term, hitAt: Infinity }] }, "hitAt"],
      [{ scoreWeight: 1, metrics: [{ ...term, hitAt: 5, fullMarkAt: 5 }] }, "both hitAt and fullMarkAt"],
      [{ scoreWeight: 1, metrics: [{ ...term, afterHours: { from: 48, to: 24 } }] }, "from 48 to 24"],
      [{ scoreWeight: 1, metrics: [{ ...term, metric: "score" }] }, "scoreWeight, not as a metric"],
    ] as const) {
      const { plugin, warnings } = checked(reward);
      expect(plugin?.factories).toEqual([factory]);
      expect(warnings).toEqual([expect.stringMatching(/^news: factory news has an invalid reward \(.*; its arms earn by score alone$/s)]);
      expect(warnings[0]).toContain(why);
    }
  });

  it("a vertical that fails to import is skipped, and the others still load", async () => {
    const root = mkdtempSync(join(tmpdir(), "factorify-verticals-"));
    dirs.push(root);
    mkdirSync(join(root, "a-typo"));
    writeFileSync(join(root, "a-typo", "index.mjs"), "export const plugin = { id: 'typo', factories: [ };\n");
    mkdirSync(join(root, "b-good"));
    writeFileSync(join(root, "b-good", "index.mjs"), VERTICAL);
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    await Effect.runPromise(runMigrations(db));

    const loaded = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));

    expect(loaded.map((l) => l.pluginId)).toEqual(["broken-vertical"]);
    await Effect.runPromise(db.close());
  });
});

// Plugin views were inserted ON CONFLICT DO NOTHING, so once a factory had a stored view a
// corrected or updated vertical view never landed (a vertical repaired after its view fell
// back to the generic default kept the generic view forever), and "Reset view" dropped a
// vertical factory to the generic default instead of the vertical's own view.
describe("vertical annotation views", () => {
  const verticalWithView = (presetName: string | null) => {
    const view = presetName === null ? "{ verdictActions: [{ id: 'x' }] }" : JSON.stringify({ ...defaultAnnotationViewConfig("fac-v"), presetName });
    return `export const plugin = {
  id: "view-vertical", name: "Views", version: "1.0.0",
  rubrics: [{ id: "rb", name: "Rubric", version: "1", passThreshold: 80, criteriaJson: "[]" }],
  factories: [{ id: "fac-v", name: "F", version: "1", outputType: "video/mp4", workflow: { name: "film", version: 1 }, defaultRubricId: "rb",
    approvalMode: "needs_human_approve", defaultAnnotationView: ${view} }],
  arms: [],
};
`;
  };
  const loadVersion = async (db: Parameters<typeof loadVerticalPluginsFromDir>[0], presetName: string | null) => {
    const root = mkdtempSync(join(tmpdir(), "factorify-views-"));
    dirs.push(root);
    mkdirSync(join(root, "v"));
    writeFileSync(join(root, "v", "index.mjs"), verticalWithView(presetName));
    await Effect.runPromise(loadVerticalPluginsFromDir(db, root));
  };
  const storedPreset = (db: Parameters<typeof loadVerticalPluginsFromDir>[0]) =>
    Schema.decodeUnknownSync(StoredPreset)(storedView(db, "fac-v")?.config_json).presetName;

  it("a repaired or updated vertical view replaces the one it stored before", async () => {
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    await Effect.runPromise(runMigrations(db));
    await loadVersion(db, null);
    expect(storedPreset(db)).toBe(defaultAnnotationViewConfig("fac-v").presetName);
    await loadVersion(db, "vertical-v1");
    expect(storedPreset(db)).toBe("vertical-v1");
    await loadVersion(db, "vertical-v2");
    expect(storedPreset(db)).toBe("vertical-v2");
    await Effect.runPromise(db.close());
  });

  it("keeps an operator's edited view, and Reset restores the vertical's view", async () => {
    const db = await Effect.runPromise(openSqliteDb(":memory:"));
    await Effect.runPromise(runMigrations(db));
    const repo = makeAnnotationViews(db.orm);
    await loadVersion(db, "vertical-v1");
    await Effect.runPromise(repo.save("fac-v", { ...defaultAnnotationViewConfig("fac-v"), presetName: "operator-edit" }));
    await loadVersion(db, "vertical-v2");
    expect(storedPreset(db)).toBe("operator-edit");
    const reset = await Effect.runPromise(repo.reset("fac-v"));
    expect(reset.presetName).toBe("vertical-v2");
    expect(storedPreset(db)).toBe("vertical-v2");
    await Effect.runPromise(db.close());
  });
});

describe("importPluginFiles", () => {
  it("answers each plugin with its problem beside it, and skips folders that hold none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-verticals-"));
    dirs.push(dir);
    for (const [name, text] of [
      ["empty", undefined],
      ["broken", "export const plugin = {"],
      ["good", `export default { id: "good" };`],
      ["nothing", "export const other = 1;"],
    ] as const) {
      mkdirSync(join(dir, name));
      if (text !== undefined) writeFileSync(join(dir, name, "index.mjs"), text);
    }
    const files = await Effect.runPromise(importPluginFiles(dir));
    expect(files.map(({ source, exported, problem }) => [source, exported, problem !== undefined])).toEqual([
      ["verticals/broken", undefined, true],
      ["verticals/good", { id: "good" }, false],
      ["verticals/nothing", undefined, false],
    ]);
    expect(await Effect.runPromise(importPluginFiles(join(dir, "absent")))).toEqual([]);
  });
});
