import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import type { PublicProviderView } from "@domains/agents";
import { makeReviewSettings } from "@domains/annotations";
import { makeArms } from "@domains/bandit-arms";
import { type AnyFactory, defineFactory, definePlugin, workflow } from "@factorify/sdk";
import { acceptedBy } from "@factorify/sdk/protocol";
import { DEFAULT_REVIEW_SETTINGS } from "@factorify/sdk/protocol";
import { tempDir } from "@factorify/testing/testing";
import { importPluginFiles } from "./plugin-files";
import { checkVerticalPlugin, loadVerticalPluginsFromDir, registerVerticalPlugin } from "./plugins";
import { factory } from "./run-workflow/testing";
import { openTestDb } from "../platform/testing";

/** A vertical with one factory whose review settings hold a mistake, one that is fine, and a broken arm. */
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
      review: { quickTags: "hands" },
    },
    {
      id: "fac-tagged",
      name: "Tagged",
      version: "1",
      outputType: "video/mp4",
      workflow: { name: "film", version: 1 },
      defaultRubricId: "rb",
      approvalMode: "needs_human_approve",
      review: { quickTags: ["hands"], autoPlay: false },
    },
  ],
  arms: [
    { id: "arm-ok", factoryId: "fac-ok", slug: "ok", status: "active", configJson: "{}" },
    { id: "arm-bad", factoryId: "fac-ok", slug: "bad", status: "sometimes", configJson: "{}" },
  ],
};
`;

const OUR_CURSOR: PublicProviderView = {
  providerId: "our-cursor",
  displayName: "Our Cursor",
  protocol: "cursor-acp",
  enabled: true,
  authMode: "oauth",
  hasApiKey: false,
  keyHint: null,
  binaryPath: null,
  homePath: null,
  baseUrl: null,
  defaultModel: null,
  isBuiltin: false,
  oauthStatus: "unknown",
  oauthAccount: null,
  updatedAt: "",
  activeOAuthFlow: null,
};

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

  it("stores the supervisor of a factory, and keeps a factory without one that cannot be used, and says why", async () => {
    const factory = (id: string, supervisor: object) => ({ id, name: id, version: "1", outputType: "text/markdown", workflow: { name: "w", version: 1 }, defaultRubricId: "rb", approvalMode: "auto_approve", supervisor });
    const usual = { agent: { name: "supervisor" }, every: "30 minutes", prompt: "Look." };
    const ofT3 = { ...usual, agent: { name: "supervisor", instanceId: "t3", model: "codex/large" } };
    const factories = [factory("good", usual), factory("unclear", { ...usual, every: 5 }), factory("without-tools", ofT3), factory("ours", { ...usual, agent: { name: "supervisor", instanceId: "our-cursor" } })];
    const root = tempDir();
    writeVertical(root, "v", `export default ${JSON.stringify({ id: "v", name: "V", version: "1", rubrics: [], arms: [], factories })}`);
    const db = await Effect.runPromise(openTestDb());
    const [loaded] = await Effect.runPromise(loadVerticalPluginsFromDir(db, root, [OUR_CURSOR]));
    expect(loaded?.warnings).toEqual([
      expect.stringMatching(/factory unclear has an invalid supervisor .*; nobody looks after it/s),
      expect.stringMatching(/factory without-tools has a supervisor that asks "t3", whose agents take no tools\. .*Claude Code.*; nobody looks after it/),
      expect.stringMatching(/factory ours has a supervisor that asks "our-cursor", whose agents take no tools/),
    ]);
    const stored = db.raw.prepare(`SELECT id, supervisor_json FROM factories ORDER BY id`).all();
    expect(stored).toMatchObject([{ id: "good", supervisor_json: JSON.stringify(usual) }, ...["ours", "unclear", "without-tools"].map((id) => ({ id, supervisor_json: null }))]);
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
  });

  it("loads the valid parts of a vertical and warns about the broken ones", async () => {
    const root = tempDir();
    writeVertical(root, "broken", VERTICAL);
    const db = await Effect.runPromise(openTestDb());

    const loaded = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));

    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.factoriesCount).toBe(2);
    expect(loaded[0]?.warnings).toEqual([expect.stringMatching(/fac-ok has an invalid review .*quickTags/s), expect.stringContaining("arm-bad")]);

    const settings = makeReviewSettings(db.orm);
    expect(await Effect.runPromise(settings.get("fac-ok"))).toEqual(DEFAULT_REVIEW_SETTINGS);
    expect(await Effect.runPromise(settings.get("fac-tagged"))).toEqual({ mode: "single", quickTags: ["hands"], autoPlay: false, autoAdvance: true });
    const arms = db.raw.prepare(`SELECT id FROM bandit_arms WHERE factory_id = 'fac-ok' ORDER BY id`).all();
    expect(arms.map((a) => String(a["id"]))).toEqual(["arm-ok"]);
  });

  it("changes a factory that is loaded again, but not an arm that is there", async () => {
    const plugin = {
      id: "v",
      name: "V",
      version: "1",
      rubrics: [{ id: "rb", name: "Rubric", version: "1", passThreshold: 80, criteriaJson: "[]" }],
      factories: [factory("f", { autoApproveMinScore: 90, unit: { name: "article" } })],
      arms: [{ id: "a", factoryId: "f", slug: "a", status: "active", configJson: "{}" }],
    } as const;
    const db = await Effect.runPromise(openTestDb());
    const row = (table: string) => db.raw.prepare(`SELECT * FROM ${table}`).get();
    await Effect.runPromise(registerVerticalPlugin(db, plugin));
    expect(row("factories")).toMatchObject({ version: "1.0.0", auto_approve_min_score: 90, reward_json: null, improve_json: null, unit_name: "article", agents_json: "[]" });

    db.raw.exec(`UPDATE bandit_arms SET status = 'retired', config_json = '{"tone":"dry"}', trials = 7`);
    const arm = row("bandit_arms");
    await Effect.runPromise(registerVerticalPlugin(db, {
      ...plugin,
      rubrics: [{ ...plugin.rubrics[0], passThreshold: 60 }],
      factories: [factory("f", { version: "2", improve: { agents: ["writer"] }, agents: [{ name: "writer" }] })],
      arms: [{ ...plugin.arms[0], configJson: '{"tone":"warm"}' }],
    }));
    expect(row("bandit_arms")).toEqual(arm);
    expect(row("rubrics")).toMatchObject({ pass_threshold: 60 });
    // A setting that the vertical takes back is gone: the column's own default (88) is for old rows only.
    expect(row("factories")).toMatchObject({
      version: "2",
      auto_approve_min_score: null,
      improve_json: '{"agents":["writer"]}',
      unit_name: null,
      agents_json: '[{"name":"writer"}]',
    });
  });

  /** What the workflow of a factory says of its arms. */
  const settings = acceptedBy(Schema.Struct({ tone: Schema.Literals(["direct", "dry"]), words: Schema.optionalKey(Schema.Int) }));
  const armOf = (slug: string, config: object) => ({ id: `f-${slug}`, factoryId: "f", slug, status: "active", configJson: JSON.stringify(config) }) as const;

  // @spec INV-WF-124
  it("stores what a workflow says of its runs and arms, as the vertical said it last", async () => {
    const db = await Effect.runPromise(openTestDb());
    const load = (over: object) => Effect.runPromise(registerVerticalPlugin(db, { id: "v", name: "V", version: "1", rubrics: [], arms: [], factories: [factory("f", over)] }));
    const stored = () => db.raw.prepare(`SELECT payload_schema_json FROM factories`).get();
    const schemas = { input: acceptedBy(Schema.Struct({ topic: Schema.String })), settings };
    await load({ schemas });
    expect(stored()).toEqual({ payload_schema_json: JSON.stringify(schemas) });
    // Its next version says less.
    await load({});
    expect(stored()).toEqual({ payload_schema_json: "{}" });
  });

  it("keeps a factory whose schemas make no sense, without them, and says why", () => {
    const checked = (schemas: object) => checkVerticalPlugin("news", { id: "p", name: "P", version: "1", rubrics: [], arms: [], factories: [{ ...factory("f"), schemas }] });
    expect(checked({ settings }).plugin?.factories[0]?.schemas).toEqual({ settings });
    const { plugin, warnings } = checked({ input: "a topic" });
    expect(plugin?.factories).toEqual([factory("f")]);
    expect(warnings).toEqual([expect.stringMatching(/^news: factory f has schemas that cannot be read \(.* at \["input"\]\); what its runs and arms are given is not checked$/)]);
  });

  // @spec INV-WF-125
  it("leaves out an arm that its workflow cannot read, and hints at a setting that the workflow does not have", () => {
    const arms = [armOf("direct", { tone: "direct", model: "sonnet", agents: {} }), armOf("bold", { tone: "bold" }), armOf("bare", {}), armOf("dry", { tone: "dry", tonne: "dry", wrods: 3 })];
    const checked = (schemas: object) => checkVerticalPlugin("news", { id: "p", name: "P", version: "1", rubrics: [], arms, factories: [{ ...factory("f"), schemas }] });
    const { plugin, warnings, hints } = checked({ settings });
    expect(plugin?.arms.map(({ slug }) => slug)).toEqual(["direct", "dry"]);
    expect(warnings).toEqual([
      'news: arm f-bold was skipped: its settings do not fit its workflow: Expected "direct" | "dry" at ["tone"]',
      'news: arm f-bare was skipped: its settings do not fit its workflow: Missing key at ["tone"]',
    ]);
    expect(hints).toEqual(['news: arm f-dry sets "tonne" and "wrods", which its workflow does not have. It has: tone, words']);
    // While nobody knows what the workflow takes, an arm may say anything.
    expect(checked({})).toMatchObject({ plugin: { arms: arms.map(({ id }) => ({ id })) }, warnings: [], hints: [] });
  });

  it("warns of a setting whose name means something else in an arm", () => {
    const schemas = { settings: acceptedBy(Schema.Struct({ model: Schema.optionalKey(Schema.String), tone: Schema.optionalKey(Schema.String) })) };
    const { plugin, warnings } = checkVerticalPlugin("news", { id: "p", name: "P", version: "1", rubrics: [], arms: [armOf("a", { model: "small" })], factories: [{ ...factory("f"), schemas }] });
    expect(plugin?.arms).toHaveLength(1);
    expect(warnings).toEqual(['news: the workflow of factory f has the setting "model", which means something else in an arm: give this setting another name']);
  });

  // @spec INV-WF-125
  it("says which stored arms a new version of the workflow can no longer read", async () => {
    const db = await Effect.runPromise(openTestDb());
    const load = async (name: string, schemas: object, arms: ReadonlyArray<ReturnType<typeof armOf>>) => {
      const root = tempDir();
      writeVertical(root, name, `export default ${JSON.stringify({ id: "v", name: "V", version: "1", rubrics: [], arms, factories: [{ ...factory("f"), schemas }] })}`);
      const [loaded] = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));
      return loaded?.warnings;
    };
    expect(await load("before", {}, [armOf("direct", { tone: "direct" }), armOf("warm", { tone: "warm" }), armOf("old", { tone: "warm" })])).toEqual([]);
    db.raw.exec(`UPDATE bandit_arms SET status = 'retired' WHERE slug = 'old'`);
    // The code has a tone that fits by now, but the stored arm keeps the one that its results were counted for.
    expect(await load("after", { settings }, [armOf("direct", { tone: "direct" }), armOf("warm", { tone: "dry" })])).toEqual([
      'verticals/after: the stored arm f-warm no longer fits the workflow of f, so its runs will fail: Expected "direct" | "dry" at ["tone"]. An arm keeps its settings, because results were counted for them: retire this one, and give an arm with another name those that fit',
    ]);
  });

  // An arm that was renamed to change its settings, or taken out of the code, went on getting runs, and nothing said so.
  it("says which arms still get runs although the code names them no more", async () => {
    const db = await Effect.runPromise(openTestDb());
    const load = async (arms: ReadonlyArray<ReturnType<typeof armOf>>) => {
      const root = tempDir();
      writeVertical(root, "news", `export default ${JSON.stringify({ id: "v", name: "V", version: "1", rubrics: [], arms, factories: [{ ...factory("f"), schemas: { settings } }] })}`);
      const [loaded] = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));
      return loaded?.hints;
    };
    const [direct, dry] = [armOf("direct", { tone: "direct" }), armOf("dry", { tone: "dry" })];
    expect(await load([direct, dry])).toEqual([]);
    // Made on the Bandits page, so the code never named it.
    await Effect.runPromise(makeArms(db.orm).create({ factoryId: "f", slug: "mine", status: "active", configJson: '{"tone":"dry"}' }));
    expect(await load([direct])).toEqual([
      "verticals/news: the arm f-dry of factory f is no longer in the code, but it is stored and active, so it still gets runs. To stop that: pnpm factorify cp bandits.setArmStatus --armId f-dry --status retired",
    ]);
    // Its new settings are wrong, which a warning says. The code does name it.
    expect(await load([direct, armOf("dry", { tone: "bold" })])).toEqual([]);
    db.raw.exec(`UPDATE bandit_arms SET status = 'retired' WHERE slug = 'dry'`);
    expect(await load([direct])).toEqual([]);
  });

  // Nothing said why a factory that got another id, or was copied with its arms, had none: its runs were made without the settings of any.
  it("says which arms are not stored, because an arm of another factory has their id", async () => {
    const db = await Effect.runPromise(openTestDb());
    const load = async (factoryId: string) => {
      const root = tempDir();
      const arms = [{ id: "arm-dry", factoryId, slug: "dry", status: "active", configJson: "{}" }];
      writeVertical(root, "news", `export default ${JSON.stringify({ id: "v", name: "V", version: "1", rubrics: [], arms, factories: [factory(factoryId)] })}`);
      const [loaded] = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));
      return loaded?.warnings;
    };
    expect(await load("article")).toEqual([]);
    expect(await load("article")).toEqual([]);
    expect(await load("short-article")).toEqual([
      'verticals/news: arm arm-dry of factory short-article was skipped: an arm of factory article has this id, with the results of its runs. Give it an id of its own',
    ]);
    expect(db.raw.prepare(`SELECT factory_id FROM bandit_arms`).all()).toEqual([{ factory_id: "article" }]);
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

  it("keeps a factory whatever kind of file it makes", () => {
    const factory = { id: "parts", name: "Parts", version: "1", outputType: "model/of-your-own", workflow: { name: "part", version: 1 }, defaultRubricId: "rb", approvalMode: "needs_human_approve" };
    const { plugin, warnings } = checkVerticalPlugin("parts", { id: "p", name: "P", version: "1", rubrics: [], arms: [], factories: [factory] });
    expect(plugin?.factories.map(({ outputType }) => outputType)).toEqual(["model/of-your-own"]);
    expect(warnings).toEqual([]);
  });

  // A pass mark of 850 failed every run, and nobody was told why.
  it("skips a factory or a rubric that asks for a score that there is not, and says which there are", () => {
    const factoryOf = (id: string, more: object) => ({ id, name: id, version: "1", outputType: "text/markdown", workflow: { name: "w", version: 1 }, defaultRubricId: "rb", approvalMode: "auto_approve", ...more });
    const rubric = (id: string, passThreshold: number | null, weight: number | null = 1) => ({ id, name: id, version: "1", passThreshold, criteriaJson: JSON.stringify([{ id: "clear", label: "Clear", weight, hardBlocker: false }]) });
    const { plugin, warnings } = checkVerticalPlugin("news", {
      id: "p", name: "P", version: "1", arms: [],
      factories: [factoryOf("none", { autoApproveMinScore: 0 }), factoryOf("all", { autoApproveMinScore: 100 }), factoryOf("over", { autoApproveMinScore: 101 }), factoryOf("under", { autoApproveMinScore: -1 })],
      rubrics: [rubric("any", 0), rubric("best", 100, 0), rubric("over", 850), rubric("under", -1), rubric("none", null), rubric("light", 85, -3), rubric("empty", 85, null)],
    });
    expect(plugin?.factories.map(({ id }) => id)).toEqual(["none", "all"]);
    expect(plugin?.rubrics.map(({ id }) => id)).toEqual(["any", "best"]);
    expect(warnings).toEqual([
      'news: factory over is not a valid factory and was skipped: Expected a score from 0 to 100 at ["autoApproveMinScore"]',
      'news: factory under is not a valid factory and was skipped: Expected a score from 0 to 100 at ["autoApproveMinScore"]',
      'news: rubric over is not a valid rubric and was skipped: Expected a score from 0 to 100 at ["passThreshold"]',
      'news: rubric under is not a valid rubric and was skipped: Expected a score from 0 to 100 at ["passThreshold"]',
      'news: rubric none is not a valid rubric and was skipped: Expected number at ["passThreshold"]',
      'news: rubric light is not a valid rubric and was skipped: Expected a weight of 0 or more at [0]["weight"] at ["criteriaJson"]',
      'news: rubric empty is not a valid rubric and was skipped: Expected number at [0]["weight"] at ["criteriaJson"]',
    ]);
  });

  // Its work would pass by a mark that nobody chose.
  it("skips a factory whose rubric it skips", () => {
    const factoryOf = (id: string, defaultRubricId: string) => ({ id, name: id, version: "1", outputType: "text/markdown", workflow: { name: "w", version: 1 }, defaultRubricId, approvalMode: "auto_approve" });
    const { plugin, warnings } = checkVerticalPlugin("news", {
      id: "p", name: "P", version: "1", arms: [],
      factories: [factoryOf("strict", "typo"), factoryOf("shared", "of-another-vertical")],
      rubrics: [{ id: "typo", name: "Typo", version: "1", passThreshold: 950, criteriaJson: "[]" }],
    });
    expect(plugin?.factories.map(({ id }) => id)).toEqual(["shared"]);
    expect(warnings).toEqual([expect.stringContaining("rubric typo is not a valid rubric"), "news: factory strict was skipped as well, because it is judged by the rubric typo"]);
  });

  // It was held to be "person", which nobody was told.
  it("says who can approve when a factory names somebody else", async () => {
    const root = tempDir();
    const approvals = ['"never"', "{ form: 90 }", '"auto"'];
    for (const [place, approval] of approvals.entries()) {
      writeVertical(root, `v${place}`, `import { defineFactory, TextOf, workflow } from ${JSON.stringify(import.meta.resolve("@factorify/sdk"))};
defineFactory({ workflow: workflow("note", { version: 1, input: TextOf("text/csv") }, () => {}), approval: ${approval} });`);
    }
    const problems = (await Effect.runPromise(importPluginFiles(root))).map(({ problem }) => problem);
    const instead = 'It must be "person", "auto", "afterwards", or a score from which work passes by itself, such as { from: 90 }';
    expect(problems).toEqual([
      `Failed to load vertical plugin v0: A factory has the approval "never". ${instead}`,
      `Failed to load vertical plugin v1: A factory has the approval {"form":90}. ${instead}`,
      undefined,
    ]);
  });

  // The control plane could not list it: JSON has no such number.
  it("skips a factory whose score is no number that can be sent", () => {
    const factory = { id: "news", name: "News", version: "1", outputType: "text/markdown", workflow: { name: "article", version: 1 }, defaultRubricId: "rb", approvalMode: "auto_approve", autoApproveMinScore: Infinity };
    const { plugin, warnings } = checkVerticalPlugin("news", { id: "p", name: "P", version: "1", rubrics: [], arms: [], factories: [factory] });
    expect(plugin?.factories).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('factory news is not a valid factory and was skipped')]);
  });

  it("says what is wrong with a factory, a rubric or an arm that it skips", () => {
    const factory = { id: "films", name: "Films", version: "1", outputType: "film", workflow: { name: "film", version: 1 }, defaultRubricId: "rb", approvalMode: "needs_human_approve" };
    const { warnings } = checkVerticalPlugin("news", { id: "p", name: "P", version: "1", rubrics: [{ id: "rb", name: "Rubric" }], arms: [{ id: 7 }], factories: [factory] });
    expect(warnings).toEqual([
      expect.stringMatching(/^news: factory films is not a valid factory and was skipped: Expected a media type such as text\/markdown or video\/mp4 at \["outputType"\]$/),
      expect.stringMatching(/^news: rubric rb is not a valid rubric and was skipped: Missing key at \["\w+"\]$/),
      expect.stringMatching(/^news: arm #0 is not a valid arm and was skipped: .+ at \["\w+"\]$/),
    ]);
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
      [{ scoreWeight: 1, metrics: [{ ...term, afterHours: { from: -24, to: -1 } }] }, "from -24 to -1, which is never"],
      [{ scoreWeight: 1, metrics: [{ ...term, metric: "score" }] }, "scoreWeight, not as a metric"],
    ] as const) {
      const { plugin, warnings } = checked(reward);
      expect(plugin?.factories).toEqual([factory]);
      expect(warnings).toEqual([expect.stringMatching(/^news: factory news has an invalid reward \(.*; its arms earn by score alone$/s)]);
      expect(warnings[0]).toContain(why);
    }
  });

  it("keeps what a factory calls one piece of its work, and leaves out a name that makes no sense, with the reason", () => {
    const factory = { id: "news", name: "News", version: "1", outputType: "text/markdown", workflow: { name: "article", version: 1 }, defaultRubricId: "rb", approvalMode: "needs_human_approve" };
    const checked = (unit: object) => checkVerticalPlugin("news", { id: "p", name: "P", version: "1", rubrics: [], arms: [], factories: [{ ...factory, unit }] });
    expect(checked({ name: "article" })).toMatchObject({ plugin: { factories: [{ ...factory, unit: { name: "article" } }] }, warnings: [] });
    for (const [unit, why] of [
      [{ name: "" }, "name"],
      [{ name: "article", each: 3 }, "each"],
    ] as const) {
      const { plugin, warnings } = checked(unit);
      expect(plugin?.factories).toEqual([factory]);
      expect(warnings).toEqual([expect.stringMatching(/^news: factory news has an invalid unit \(.*; its costs are not told for each piece of work$/s)]);
      expect(warnings[0]).toContain(why);
    }
  });

  // @spec INV-WF-121
  it("names two factories that have one id, says what to write, and takes the last one as before", async () => {
    const vertical = (id: string, names: ReadonlyArray<string>) => ({ id, name: id, version: "1", rubrics: [], arms: [], factories: names.map((name) => factory("article", { name })) });
    const root = tempDir();
    writeVertical(root, "a-news", `export default ${JSON.stringify(vertical("news", ["Article", "Short notes"]))}`);
    writeVertical(root, "b-notes", `export default ${JSON.stringify(vertical("notes", ["Long notes"]))}`);
    const db = await Effect.runPromise(openTestDb());
    const loaded = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));
    const and = 'has too. They become one factory, with the arms of both and all else from the last one. Give one an id of its own: defineFactory({ id: "article-2", ... })';
    expect(loaded.map(({ hints }) => hints)).toEqual([
      [`verticals/a-news: "Short notes" has the id "article", which "Article" in verticals/a-news ${and}`],
      [`verticals/b-notes: "Long notes" has the id "article", which "Short notes" in verticals/a-news ${and}`],
    ]);
    expect(loaded.flatMap(({ warnings }) => warnings)).toEqual([]);
    expect(db.raw.prepare(`SELECT id, name FROM factories WHERE id = 'article'`).all()).toMatchObject([{ id: "article", name: "Long notes" }]);
  });

  // A copy that keeps the id of the rubric it was copied with was judged by the other's criteria and pass mark, and nothing said so.
  it("names a rubric that takes the place of another one with its id, and says nothing of one that is shared", async () => {
    const vertical = (id: string, passThreshold: number, name = "House style") => {
      const rubrics = [{ id: "house-style", name, version: "1", passThreshold, criteriaJson: "[]" }];
      return `export default ${JSON.stringify({ id, name: id, version: "1", rubrics, arms: [], factories: [factory(id, { defaultRubricId: "house-style" })] })}`;
    };
    const root = tempDir();
    writeVertical(root, "a-news", vertical("news", 95));
    writeVertical(root, "b-notes", vertical("notes", 95, "Notes rubric"));
    writeVertical(root, "c-example", vertical("example", 60));
    const db = await Effect.runPromise(openTestDb());
    const loaded = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));
    expect(loaded.map(({ hints }) => hints)).toEqual([
      [],
      [],
      ['verticals/c-example: the rubric "house-style" has another pass mark or other criteria than an earlier one with this id. This one now counts for the factories of both. Give one an id of its own, or none'],
    ]);
    expect(loaded.flatMap(({ warnings }) => warnings)).toEqual([]);
    expect(db.raw.prepare(`SELECT pass_threshold FROM rubrics WHERE id = 'house-style'`).all()).toEqual([{ pass_threshold: 60 }]);
  });

  it("names it also when both are in one vertical, whose factories were made with `definePlugin`", () => {
    const write = workflow("write", { version: 1, input: Schema.Null }, () => Effect.succeed("done"));
    const judgedBy = (id: string, passMark: number) => defineFactory({ id, workflow: write, rubric: { id: "house-style", passMark, criteria: [] } });
    const hintsOf = (...factories: ReadonlyArray<AnyFactory>) => checkVerticalPlugin("verticals/news", definePlugin({ id: "news", factories })).hints;
    expect(hintsOf(judgedBy("article", 95), judgedBy("notes", 95))).toEqual([]);
    expect(hintsOf(judgedBy("article", 95), judgedBy("notes", 60))).toEqual([
      'verticals/news: the rubric "house-style" has another pass mark or other criteria than an earlier one with this id. This one now counts for the factories of both. Give one an id of its own, or none',
    ]);
  });

  // Nothing checks the types of a vertical before it is loaded.
  it("says what to write when a workflow leaves out what a run is given, or gives something that is no schema", async () => {
    const root = tempDir();
    const wrong = [
      ["input", "{ version: 1 }"],
      ["input", "{ version: 1, input: { topic: String } }"],
      ["output", '{ version: 1, input: TextOf("text/csv"), output: { text: String } }'],
      ["tone", '{ version: 1, input: TextOf("text/csv"), settings: { tone: ["direct", "dry"] } }'],
    ] as const;
    for (const [place, [, options]] of wrong.entries()) {
      writeVertical(root, `v${place}`, `import { TextOf, workflow } from ${JSON.stringify(import.meta.resolve("@factorify/sdk"))};\nworkflow("note", ${options}, () => {});\n`);
    }
    const problems = (await Effect.runPromise(importPluginFiles(root))).map(({ problem }) => problem);
    expect(problems).toEqual(wrong.map(([field], place) => {
      const says = `Failed to load vertical plugin v${place}: The workflow "note" needs a schema for its ${field}, such as Schema.Struct({ topic: Schema.String })`;
      return field === "input" ? `${says}, or Schema.Struct({}) when the title of a run is enough` : says;
    }));
  });

  // Otherwise a syntax error in one vertical would keep the whole control plane from starting.
  it("a vertical that fails to import is skipped, and the others still load", async () => {
    const root = tempDir();
    writeVertical(root, "a-typo", "export const plugin = { id: 'typo', factories: [ };\n");
    writeVertical(root, "b-good", VERTICAL);
    const db = await Effect.runPromise(openTestDb());

    const loaded = await Effect.runPromise(loadVerticalPluginsFromDir(db, root));

    expect(loaded.map((l) => l.pluginId)).toEqual([null, "broken-vertical"]);
    expect(loaded[0]?.warnings).toEqual([expect.stringContaining("Failed to load vertical plugin a-typo: ")]);
  });

  it("says of a folder with code that it has no index file, and goes on with the others", async () => {
    const root = tempDir();
    writeVertical(root, "good", VERTICAL);
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "notes", "notes.ts"), "");
    // To a private vertical that is no longer there.
    symlinkSync(join(root, "gone"), join(root, "old"));
    const loaded = await Effect.runPromise(loadVerticalPluginsFromDir(await Effect.runPromise(openTestDb()), root));
    expect(loaded.map(({ pluginId, hints }) => [pluginId, hints])).toEqual([["broken-vertical", []], [null, [expect.stringMatching(/^verticals\/notes has no index\.ts/)]]]);
  });

  // The control plane did not start for one, such as the "lost+found" of a disk that holds the verticals.
  // @spec INV-WF-149
  it("goes on beside a folder that it may not look into", async () => {
    const root = tempDir();
    writeVertical(root, "good", VERTICAL);
    const closed = join(root, "lost+found");
    mkdirSync(closed, { mode: 0 });
    const loaded = await Effect.runPromise(loadVerticalPluginsFromDir(await Effect.runPromise(openTestDb()), root)).finally(() => chmodSync(closed, 0o700));
    expect(loaded.map(({ pluginId, hints }) => [pluginId, hints])).toEqual([["broken-vertical", []]]);
  });
});

describe("a vertical's review settings", () => {
  const checked = (review: object) => {
    const factory = { id: "news", name: "News", version: "1", outputType: "text/markdown", workflow: { name: "article", version: 1 }, defaultRubricId: "rb", approvalMode: "needs_human_approve", review };
    const { plugin, warnings } = checkVerticalPlugin("news", { id: "p", name: "P", version: "1", rubrics: [], arms: [], factories: [factory] });
    return { review: plugin?.factories[0]?.review, warnings };
  };

  it("may give some of them, and are left out with the reason when they make no sense", () => {
    expect(checked({ quickTags: ["hands", "pacing"] })).toEqual({ review: { quickTags: ["hands", "pacing"] }, warnings: [] });
    expect(checked({ mode: "blind-comparison" })).toEqual({ review: { mode: "blind-comparison" }, warnings: [] });
    for (const [wrong, why] of [
      [{ mode: "blind" }, "blind-comparison"],
      [{ quickTags: "hands" }, "quickTags"],
      [{ quicktags: ["hands"] }, "quicktags"],
    ] as const) {
      const { review, warnings } = checked(wrong);
      expect(review).toBeUndefined();
      expect(warnings).toEqual([expect.stringMatching(/^news: factory news has an invalid review \(.*; its review page has the default settings$/s)]);
      expect(warnings[0]).toContain(why);
    }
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
