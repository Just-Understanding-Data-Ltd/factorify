import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { makeAnnotationViews } from "@factorify/annotations";
import { tempDir } from "@factorify/testing/testing";
import { controlPlaneSchema } from "./db/schema";
import { importPluginFiles } from "./plugin-files";
import { checkVerticalPlugin, loadVerticalPluginsFromDir } from "./plugins";
import { defaultAnnotationViewConfig } from "./schemas";
import { openTestDb } from "./use-cases/testing";

const { annotationViews } = controlPlaneSchema;

const storedView = (db: Parameters<typeof loadVerticalPluginsFromDir>[0], factoryId: string) =>
  db.orm.select().from(annotationViews).where(eq(annotationViews.factory_id, factoryId)).get();

const StoredPreset = Schema.fromJsonString(Schema.Struct({ presetName: Schema.String }));

/** A vertical with a misplaced bracket: a whole factory sits inside the previous factory's verdictActions. */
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

const writeVertical = (root: string, folder: string, source: string): void => {
  mkdirSync(join(root, folder));
  writeFileSync(join(root, folder, "index.mjs"), source);
};

describe("vertical plugin loading", () => {
  it("skips an arm that sets an agent its factory does not declare", async () => {
    const root = tempDir();
    const arm = (slug: string, agent: string) => ({ id: slug, factoryId: "f", slug, status: "active", configJson: JSON.stringify({ agents: { [agent]: { reasoning: "low" } } }) });
    const plugin = {
      id: "v",
      name: "V",
      version: "1",
      rubrics: [],
      factories: [{ id: "f", name: "F", version: "1", outputType: "text/markdown", workflow: { name: "w", version: 1 }, agents: [{ name: "writer" }], defaultRubricId: "rb", approvalMode: "auto_approve" }],
      arms: [arm("good", "writer"), arm("typo", "writter")],
    };
    writeVertical(root, "v", `export default ${JSON.stringify(plugin)}`);
    const db = await Effect.runPromise(openTestDb());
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

  it("validates improve.learnFrom and refuses it when reward has no metrics", () => {
    const base = (id: string, extra: object) => ({
      id,
      name: id,
      version: "1",
      outputType: "text/markdown",
      workflow: { name: "w", version: 1 },
      agents: [{ name: "writer" }],
      defaultRubricId: "rb",
      approvalMode: "auto_approve",
      ...extra,
    });
    const rewardWithMetric = { scoreWeight: 0, metrics: [{ metric: "stayed_pct", weight: 1, fullMarkAt: 100 }] };
    const rewardNoMetrics = { scoreWeight: 1, metrics: [] };

    const ok = checkVerticalPlugin("v/index.ts", {
      id: "v",
      name: "V",
      version: "1",
      rubrics: [],
      arms: [],
      factories: [
        base("defaults", { reward: rewardWithMetric, improve: { agents: ["writer"], learnFrom: { by: "reward" } } }),
        base("custom", { reward: rewardWithMetric, improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.5, best: 0.5 } } }),
      ],
    });
    expect(ok.warnings).toEqual([]);
    expect(ok.plugin?.factories.map(({ id, improve }) => [id, improve?.learnFrom])).toEqual([
      ["defaults", { by: "reward" }],
      ["custom", { by: "reward", minRuns: 4, worst: 0.5, best: 0.5 }],
    ]);

    const bad = checkVerticalPlugin("v/index.ts", {
      id: "v",
      name: "V",
      version: "1",
      rubrics: [],
      arms: [],
      factories: [
        base("no-reward", { improve: { agents: ["writer"], learnFrom: { by: "reward" } } }),
        base("score-only", { reward: rewardNoMetrics, improve: { agents: ["writer"], learnFrom: { by: "reward" } } }),
        base("too-few", { reward: rewardWithMetric, improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 3 } } }),
        base("non-int", { reward: rewardWithMetric, improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4.5 } } }),
        base("zero-worst", { reward: rewardWithMetric, improve: { agents: ["writer"], learnFrom: { by: "reward", worst: 0 } } }),
        base("sum-over-one", { reward: rewardWithMetric, improve: { agents: ["writer"], learnFrom: { by: "reward", worst: 0.6, best: 0.5 } } }),
        base("default-sum-over-one", { reward: rewardWithMetric, improve: { agents: ["writer"], learnFrom: { by: "reward", worst: 0.8 } } }),
      ],
    });
    expect(bad.plugin?.factories.map(({ id, improve }) => [id, improve])).toEqual([
      ["no-reward", undefined],
      ["score-only", undefined],
      ["too-few", undefined],
      ["non-int", undefined],
      ["zero-worst", undefined],
      ["sum-over-one", undefined],
      ["default-sum-over-one", undefined],
    ]);
    expect(bad.warnings).toHaveLength(7);
    expect(bad.warnings[0]).toMatch(/no-reward.*reward.*metrics/i);
    expect(bad.warnings[1]).toMatch(/score-only.*reward.*metrics/i);
  });

  it("loads a vertical through a link, as a linked worktree has them", async () => {
    const [root, elsewhere] = [tempDir(), tempDir()];
    writeFileSync(join(elsewhere, "index.ts"), VERTICAL);
    symlinkSync(elsewhere, join(root, "linked"), "dir");
    const db = await Effect.runPromise(openTestDb());
    expect((await Effect.runPromise(loadVerticalPluginsFromDir(db, root))).map((entry) => entry.pluginId)).toEqual(["broken-vertical"]);
    await Effect.runPromise(db.close());
  });

  it("loads the valid parts of a vertical and warns about the broken ones", async () => {
    const root = tempDir();
    writeVertical(root, "broken", VERTICAL);
    const db = await Effect.runPromise(openTestDb());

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

  // Otherwise a syntax error in one vertical would keep the whole control plane from starting.
  it("a vertical that fails to import is skipped, and the others still load", async () => {
    const root = tempDir();
    writeVertical(root, "a-typo", "export const plugin = { id: 'typo', factories: [ };\n");
    writeVertical(root, "b-good", VERTICAL);
    const db = await Effect.runPromise(openTestDb());

    const loaded = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));

    expect(loaded.map((l) => l.pluginId)).toEqual(["broken-vertical"]);
    await Effect.runPromise(db.close());
  });
});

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
    const root = tempDir();
    writeVertical(root, "v", verticalWithView(presetName));
    await Effect.runPromise(loadVerticalPluginsFromDir(db, root));
  };
  const storedPreset = (db: Parameters<typeof loadVerticalPluginsFromDir>[0]) =>
    Schema.decodeUnknownSync(StoredPreset)(storedView(db, "fac-v")?.config_json).presetName;

  it("a repaired or updated vertical view replaces the one it stored before", async () => {
    const db = await Effect.runPromise(openTestDb());
    await loadVersion(db, null);
    expect(storedPreset(db)).toBe(defaultAnnotationViewConfig("fac-v").presetName);
    await loadVersion(db, "vertical-v1");
    expect(storedPreset(db)).toBe("vertical-v1");
    await loadVersion(db, "vertical-v2");
    expect(storedPreset(db)).toBe("vertical-v2");
    await Effect.runPromise(db.close());
  });

  it("keeps an operator's edited view, and Reset restores the vertical's view", async () => {
    const db = await Effect.runPromise(openTestDb());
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
    const dir = tempDir();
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
