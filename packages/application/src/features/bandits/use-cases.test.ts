import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { reasoningOption } from "@factorify/provider-core/model";
import { acceptedBy } from "@factorify/sdk/protocol";
import { failureOf, parseJson, plansOf, run } from "@factorify/testing/testing";
import { registerVerticalPlugin } from "../../workflows/plugins";
import { addStagesFactory, factory } from "../../workflows/run-workflow/testing";
import { createBanditArm, listBandits, selectBanditArm, setBanditArmStatus } from "./use-cases";
import { listFactories } from "../factories/use-cases";
import { ArmRoleSchema } from "../../platform/schemas-execution";
import { openUseCaseTestDeps } from "../../platform/testing";

const setup = () => run(openUseCaseTestDeps());

const arm = (factoryId: string, slug: string, configJson = "{}") => ({ factoryId, slug, configJson });

describe("bandit use cases", () => {
  it("stamps a new arm with a config hash that ignores key order", async () => {
    const { deps, events } = await setup();
    const first = await run(createBanditArm.run(deps, arm("f1", "a", '{"tone":"warm","length":30}')));
    const second = await run(createBanditArm.run(deps, arm("f1", "b", '{"length":30,"tone":"warm"}')));
    expect(first.configHash).toBe(second.configHash);
    expect(parseJson(first.arm.config_json)).toEqual({
      length: 30,
      tone: "warm",
      role: "explore",
      configHash: first.configHash,
      createdBy: "operator",
    });
    expect(events.filter((e) => e.type === "bandit.updated")).toHaveLength(2);
  });

  // One role could be chosen that the list then called "baseline".
  it("shows each arm with the role that it was made with", async () => {
    const { deps } = await setup();
    const roles = ArmRoleSchema.literals;
    for (const role of roles) await run(createBanditArm.run(deps, { ...arm("f1", role), role }));
    const { arms } = await run(listBandits.run(deps, { factoryId: "f1" }));
    expect(Object.fromEntries(arms.map(({ slug, role }) => [slug, role]))).toEqual(Object.fromEntries(roles.map((role) => [role, role])));
  });

  it("refuses an arm whose config is not a JSON object, or without a slug", async () => {
    const { deps } = await setup();
    expect((await failureOf(createBanditArm.run(deps, arm("f1", "a", "not json")))).message).toContain(
      "configJson must be valid JSON object",
    );
    for (const configJson of ["[1,2]", "null", "7"]) {
      expect((await failureOf(createBanditArm.run(deps, arm("f1", "a", configJson)))).message).toContain(
        "configJson must be a JSON object",
      );
    }
    expect((await failureOf(createBanditArm.run(deps, arm("f1", "  ")))).message).toContain("factoryId and slug are required");
  });

  it("refuses an arm its factory's agents cannot run with, and says why", async () => {
    const { db, deps } = await setup();
    const factory = { version: "1", outputType: "text/markdown", defaultRubricId: "rb", approvalMode: "auto_approve" } as const;
    await run(
      registerVerticalPlugin(db, {
        id: "v",
        name: "V",
        version: "1",
        rubrics: [],
        arms: [],
        factories: [
          { ...factory, id: "articles", name: "Articles", workflow: { name: "article", version: 1 }, agents: [{ name: "writer", model: "opus" }] },
        ],
      }),
    );
    addStagesFactory(db, "old");
    let named = 0;
    const create = (settings: object, factoryId = "articles") => {
      const configJson = JSON.stringify(settings);
      named += 1;
      return run(createBanditArm.run(deps, arm(factoryId, `arm-${named}`, configJson)).pipe(Effect.match({ onSuccess: () => "created", onFailure: ({ code, message }) => `${code}: ${message}` })));
    };
    const writer = (settings: object) => create({ agents: { writer: settings } });

    expect(await create({ agents: { editor: { model: "opus" } } })).toMatch(/^bad_request: The arm sets "editor".*Its agents: writer$/);
    expect(await writer({ reasoning: "highest" })).toMatch(/^bad_request: .*cannot be used/);
    // Nobody has listed Claude's models yet, so nothing says that this does not fit.
    expect(await writer({ reasoning: "max" })).toBe("created");

    const effort = reasoningOption("effort", "Effort", [{ id: "low" }, { id: "high" }]);
    const models = [{ id: "opus", label: "Opus", options: [effort] }, { id: "haiku", label: "Haiku", isDefault: true, options: [] }];
    await run(deps.providerCredentials.updateOAuthFlowFromWorker({ workerId: "w1", providerModels: [{ providerId: "claude", models, fallbackOptions: [] }] }));
    expect(await writer({ reasoning: "low" })).toBe("created");
    expect(await writer({ options: { effort: "high" } })).toBe("created");
    expect(await writer({ reasoning: "max" })).toMatch(/^bad_request: Agent "writer": .*"opus" does not take the reasoning level "max"\. It takes: low, high$/);
    expect(await writer({ options: { fastMode: true } })).toMatch(/has no option "fastMode"/);
    expect(await writer({ model: "haiku", reasoning: "low" })).toMatch(/does not let its reasoning be set/);
    // A model that is not listed runs, but not with settings nobody can check.
    expect(await writer({ model: "opus-next" })).toBe("created");
    expect(await writer({ model: "opus-next", reasoning: "low" })).toMatch(/does not say which settings "opus-next" takes/);
    // A factory without a workflow has yet to say which agents it has.
    expect(await create({ agents: ["anything"], reasoning: "deep" }, "old")).toBe("created");

    const { factories } = await run(listFactories.run(deps, {}));
    expect(factories.map(({ id, agents }) => ({ id, agents }))).toEqual([{ id: "articles", agents: [{ name: "writer", model: "opus" }] }, { id: "old", agents: [] }]);
  });

  // @spec INV-WF-127
  it("refuses an arm that its workflow cannot read, or with a setting that nothing has, and says what it can set", async () => {
    const { db, deps } = await setup();
    const settings = acceptedBy(Schema.Struct({ tone: Schema.Literals(["direct", "dry"]), words: Schema.optionalKey(Schema.Int) }));
    // Its code reads "voice" out of the arm as it did before it had settings.
    const arms = [{ id: "news-first", factoryId: "news", slug: "first", status: "active", configJson: '{"tone":"dry","voice":"calm"}' }] as const;
    await run(registerVerticalPlugin(db, { id: "v", name: "V", version: "1", rubrics: [], arms, factories: [factory("news", { schemas: { settings } }), factory("silent")] }));
    const create = (config: object, factoryId = "news") =>
      run(createBanditArm.run(deps, arm(factoryId, "made", JSON.stringify(config))).pipe(Effect.match({ onSuccess: () => "created", onFailure: ({ code, message }) => `${code}: ${message}` })));

    expect(await create({ tone: "bold", words: "many" })).toBe(
      'bad_request: The arm does not fit the settings of "news": Expected "direct" | "dry" at ["tone"], Expected number at ["words"]',
    );
    expect(await create({ tone: "dry", tonne: "dry", wrods: 3 })).toBe('bad_request: "tonne" and "wrods" are no settings of "news". It has: tone, words');
    expect(await create({ tone: "dry", wrods: 3 })).toBe('bad_request: "wrods" is no setting of "news". It has: tone, words');
    expect(await create({ tone: "dry", voice: "warm", provider: "claude", model: "opus", reasoning: "low" })).toBe("created");
    // What nobody said of a factory is no mistake of the arm.
    expect(await create({ tone: "bold", tonne: 3 }, "silent")).toBe("created");
    expect(await create({ tone: "bold" }, "not-loaded-yet")).toBe("created");
  });

  it("judges the arms factory by factory, so those of different ones never compete", async () => {
    const { deps } = await setup();
    for (const [factoryId, slug] of [["f1", "a"], ["f1", "b"], ["f2", "c"]] as const) {
      await run(createBanditArm.run(deps, arm(factoryId, slug)));
    }
    const all = await run(listBandits.run(deps, {}));
    const leadersByFactory = all.arms.filter((a) => a.isLeader).map((a) => a.factory_id).sort();
    expect(leadersByFactory).toEqual(["f1", "f2"]);

    const one = await run(listBandits.run(deps, { factoryId: "f1" }));
    expect(one.arms.map((a) => a.slug).sort()).toEqual(["a", "b"]);
  });

  // @spec INV-DISPATCH-107
  it("reads the runs of every factory's arms at once, and only those that its figures come from", async () => {
    const { db, deps } = await setup();
    const plans = () => plansOf(db.raw, () => void Effect.runSync(listBandits.run(deps, {})));
    for (const id of ["f1", "f2", "f3"]) await run(createBanditArm.run(deps, arm(id, "a")));
    const ofThree = plans();
    for (const id of ["f4", "f5", "f6"]) await run(createBanditArm.run(deps, arm(id, "a")));
    expect(plans()).toEqual(ofThree);
    expect(ofThree.filter((plan) => /^SCAN (?!(?:a|bandit_arms|factories|\(subquery-\d+\))(?: |$))/.test(plan))).toEqual([]);
    // An arm with few runs must not cost a walk through all runs of its factory.
    expect(new Set(ofThree.filter((plan) => plan.startsWith("SEARCH factory_runs ")))).toEqual(new Set(["SEARCH factory_runs USING INDEX idx_runs_arm (factory_id=? AND arm_id=?)"]));
  });

  it("selects only active arms and reports not_found when there are none", async () => {
    const { deps } = await setup();
    const created = await run(createBanditArm.run(deps, arm("f1", "only")));
    const selected = await run(selectBanditArm.run(deps, { factoryId: "f1", seed: 7 }));
    expect(selected.selected.arm.id).toBe(created.arm.id);
    expect((await run(deps.instrumentation.listEventsKeyset({ eventTypes: ["bandit_arm_selected"] }))).events).toHaveLength(1);

    await run(setBanditArmStatus.run(deps, { armId: created.arm.id, status: "retired" }));
    expect((await failureOf(selectBanditArm.run(deps, { factoryId: "f1" }))).message).toContain(
      "No active bandit arms",
    );
    expect((await failureOf(setBanditArmStatus.run(deps, { armId: "missing", status: "active" }))).code).toBe("not_found");
  });
});
