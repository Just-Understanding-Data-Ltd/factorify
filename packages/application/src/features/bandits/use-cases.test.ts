import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { reasoningOption } from "@factorify/provider-core/model";
import { acceptedBy } from "@factorify/sdk/protocol";
import { parseJson, plansOfEffect } from "@factorify/testing/testing";
import { registerVerticalPlugin } from "../../workflows/plugins";
import { addStagesFactory, factory } from "../../workflows/run-workflow/testing";
import { createBanditArm, listBandits, selectBanditArm, setBanditArmStatus } from "./use-cases";
import { listFactories } from "../factories/use-cases";
import { ArmRoleSchema } from "../../platform/schemas-execution";
import { openUseCaseTestDeps } from "../../platform/testing";

const setup = () => openUseCaseTestDeps();

const arm = (factoryId: string, slug: string, configJson = "{}") => ({ factoryId, slug, configJson });

describe("bandit use cases", () => {
  it.effect("stamps a new arm with a config hash that ignores key order", () => Effect.gen(function* () {
    const { deps, events } = yield* setup();
    const first = yield* createBanditArm.run(deps, arm("f1", "a", '{"tone":"warm","length":30}'));
    const second = yield* createBanditArm.run(deps, arm("f1", "b", '{"length":30,"tone":"warm"}'));
    expect(first.configHash).toBe(second.configHash);
    expect(parseJson(first.arm.config_json)).toEqual({
      length: 30,
      tone: "warm",
      role: "explore",
      configHash: first.configHash,
      createdBy: "operator",
    });
    expect(events.filter((e) => e.type === "bandit.updated")).toHaveLength(2);
  }));

  // One role could be chosen that the list then called "baseline".
  it.effect("shows each arm with the role that it was made with", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const roles = ArmRoleSchema.literals;
    for (const role of roles) yield* createBanditArm.run(deps, { ...arm("f1", role), role });
    const { arms } = yield* listBandits.run(deps, { factoryId: "f1" });
    expect(Object.fromEntries(arms.map(({ slug, role }) => [slug, role]))).toEqual(Object.fromEntries(roles.map((role) => [role, role])));
  }));

  it.effect("refuses an arm whose config is not a JSON object, or without a slug", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    expect((yield* Effect.flip(createBanditArm.run(deps, arm("f1", "a", "not json")))).message).toContain(
      "configJson must be valid JSON object",
    );
    for (const configJson of ["[1,2]", "null", "7"]) {
      expect((yield* Effect.flip(createBanditArm.run(deps, arm("f1", "a", configJson)))).message).toContain(
        "configJson must be a JSON object",
      );
    }
    expect((yield* Effect.flip(createBanditArm.run(deps, arm("f1", "  ")))).message).toContain("factoryId and slug are required");
  }));

  it.effect("refuses an arm its factory's agents cannot run with, and says why", () => Effect.gen(function* () {
    const { db, deps } = yield* setup();
    const factory = { version: "1", outputType: "text/markdown", defaultRubricId: "rb", approvalMode: "auto_approve" } as const;
    yield* registerVerticalPlugin(db, {
      id: "v",
      name: "V",
      version: "1",
      rubrics: [],
      arms: [],
      factories: [
        { ...factory, id: "articles", name: "Articles", workflow: { name: "article", version: 1 }, agents: [{ name: "writer", model: "opus" }] },
      ],
    });
    addStagesFactory(db, "old");
    let named = 0;
    const create = (settings: object, factoryId = "articles") => {
      const configJson = JSON.stringify(settings);
      named += 1;
      return createBanditArm.run(deps, arm(factoryId, `arm-${named}`, configJson)).pipe(Effect.match({ onSuccess: () => "created", onFailure: ({ code, message }) => `${code}: ${message}` }));
    };
    const writer = (settings: object) => create({ agents: { writer: settings } });

    expect(yield* create({ agents: { editor: { model: "opus" } } })).toMatch(/^bad_request: The arm sets "editor".*Its agents: writer$/);
    expect(yield* writer({ reasoning: "highest" })).toMatch(/^bad_request: .*cannot be used/);
    // Nobody has listed Claude's models yet, so nothing says that this does not fit.
    expect(yield* writer({ reasoning: "max" })).toBe("created");

    const effort = reasoningOption("effort", "Effort", [{ id: "low" }, { id: "high" }]);
    const models = [{ id: "opus", label: "Opus", options: [effort] }, { id: "haiku", label: "Haiku", isDefault: true, options: [] }];
    yield* deps.providerCredentials.updateOAuthFlowFromWorker({ workerId: "w1", providerModels: [{ providerId: "claude", models, fallbackOptions: [] }] });
    expect(yield* writer({ reasoning: "low" })).toBe("created");
    expect(yield* writer({ options: { effort: "high" } })).toBe("created");
    expect(yield* writer({ reasoning: "max" })).toMatch(/^bad_request: Agent "writer": .*"opus" does not take the reasoning level "max"\. It takes: low, high$/);
    expect(yield* writer({ options: { fastMode: true } })).toMatch(/has no option "fastMode"/);
    expect(yield* writer({ model: "haiku", reasoning: "low" })).toMatch(/does not let its reasoning be set/);
    // A model that is not listed runs, but not with settings nobody can check.
    expect(yield* writer({ model: "opus-next" })).toBe("created");
    expect(yield* writer({ model: "opus-next", reasoning: "low" })).toMatch(/does not say which settings "opus-next" takes/);
    // A factory without a workflow has yet to say which agents it has.
    expect(yield* create({ agents: ["anything"], reasoning: "deep" }, "old")).toBe("created");

    const { factories } = yield* listFactories.run(deps, {});
    expect(factories.map(({ id, agents }) => ({ id, agents }))).toEqual([{ id: "articles", agents: [{ name: "writer", model: "opus" }] }, { id: "old", agents: [] }]);
  }));

  // @spec INV-WF-127
  it.effect("refuses an arm that its workflow cannot read, or with a setting that nothing has, and says what it can set", () => Effect.gen(function* () {
    const { db, deps } = yield* setup();
    const settings = acceptedBy(Schema.Struct({ tone: Schema.Literals(["direct", "dry"]), words: Schema.optionalKey(Schema.Int) }));
    // Its code reads "voice" out of the arm as it did before it had settings.
    const arms = [{ id: "news-first", factoryId: "news", slug: "first", status: "active", configJson: '{"tone":"dry","voice":"calm"}' }] as const;
    yield* registerVerticalPlugin(db, { id: "v", name: "V", version: "1", rubrics: [], arms, factories: [factory("news", { schemas: { settings } }), factory("silent")] });
    const create = (config: object, factoryId = "news") =>
      createBanditArm.run(deps, arm(factoryId, "made", JSON.stringify(config))).pipe(Effect.match({ onSuccess: () => "created", onFailure: ({ code, message }) => `${code}: ${message}` }));

    expect(yield* create({ tone: "bold", words: "many" })).toBe(
      'bad_request: The arm does not fit the settings of "news": Expected "direct" | "dry" at ["tone"], Expected number at ["words"]',
    );
    expect(yield* create({ tone: "dry", tonne: "dry", wrods: 3 })).toBe('bad_request: "tonne" and "wrods" are no settings of "news". It has: tone, words');
    expect(yield* create({ tone: "dry", wrods: 3 })).toBe('bad_request: "wrods" is no setting of "news". It has: tone, words');
    expect(yield* create({ tone: "dry", voice: "warm", provider: "claude", model: "opus", reasoning: "low" })).toBe("created");
    // What nobody said of a factory is no mistake of the arm.
    expect(yield* create({ tone: "bold", tonne: 3 }, "silent")).toBe("created");
    expect(yield* create({ tone: "bold" }, "not-loaded-yet")).toBe("created");
  }));

  it.effect("judges the arms factory by factory, so those of different ones never compete", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    for (const [factoryId, slug] of [["f1", "a"], ["f1", "b"], ["f2", "c"]] as const) {
      yield* createBanditArm.run(deps, arm(factoryId, slug));
    }
    const all = yield* listBandits.run(deps, {});
    const leadersByFactory = all.arms.filter((a) => a.isLeader).map((a) => a.factory_id).sort();
    expect(leadersByFactory).toEqual(["f1", "f2"]);

    const one = yield* listBandits.run(deps, { factoryId: "f1" });
    expect(one.arms.map((a) => a.slug).sort()).toEqual(["a", "b"]);
  }));

  // @spec INV-DISPATCH-107
  it.effect("reads the runs of every factory's arms at once, and only those that its figures come from", () => Effect.gen(function* () {
    const { db, deps } = yield* setup();
    const plans = plansOfEffect(db.raw, listBandits.run(deps, {}));
    for (const id of ["f1", "f2", "f3"]) yield* createBanditArm.run(deps, arm(id, "a"));
    const ofThree = yield* plans;
    for (const id of ["f4", "f5", "f6"]) yield* createBanditArm.run(deps, arm(id, "a"));
    expect(yield* plans).toEqual(ofThree);
    expect(ofThree.filter((plan) => /^SCAN (?!(?:a|bandit_arms|factories|\(subquery-\d+\))(?: |$))/.test(plan))).toEqual([]);
    // An arm with few runs must not cost a walk through all runs of its factory.
    expect(new Set(ofThree.filter((plan) => plan.startsWith("SEARCH factory_runs ")))).toEqual(new Set([
      "SEARCH factory_runs USING INDEX idx_runs_arm (factory_id=? AND arm_id=?)",
      "SEARCH factory_runs USING INDEX idx_runs_counted_arm (factory_id=? AND counted_arm_id=?)",
    ]));
  }));

  it.effect("selects only active arms and reports not_found when there are none", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const created = yield* createBanditArm.run(deps, arm("f1", "only"));
    const selected = yield* selectBanditArm.run(deps, { factoryId: "f1", seed: 7 });
    expect(selected.selected.arm.id).toBe(created.arm.id);
    expect((yield* deps.instrumentation.listEventsKeyset({ eventTypes: ["bandit_arm_selected"] })).events).toHaveLength(1);

    yield* setBanditArmStatus.run(deps, { armId: created.arm.id, status: "retired" });
    expect((yield* Effect.flip(selectBanditArm.run(deps, { factoryId: "f1" }))).message).toContain(
      "No active bandit arms",
    );
    expect((yield* Effect.flip(setBanditArmStatus.run(deps, { armId: "missing", status: "active" }))).code).toBe("not_found");
  }));
});
