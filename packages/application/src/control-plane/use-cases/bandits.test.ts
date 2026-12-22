import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig, type FactorifyConfig } from "@tx-agent-kit/config";
import { reasoningOption } from "@tx-agent-kit/provider-core/model";
import { registerVerticalPlugin } from "../plugins";
import { addStagesFactory } from "../run-workflow/testing";
import { decodeUseCaseInput } from "../use-case";
import { createBanditArm, evaluateFunnel, listBandits, selectBanditArm, setBanditArmStatus } from "./bandits";
import { listFactories } from "./factories";
import { listProviderQuotas, upsertProviderQuota } from "./quotas";
import { fixedConfigStore, openUseCaseTestDeps, parseJson } from "./testing";

// The use cases run straight against an in-memory database: no HTTP server, no ports.
const setup = async (config: FactorifyConfig = defaultFactorifyConfig) => {
  const { db, deps, events } = await Effect.runPromise(openUseCaseTestDeps(fixedConfigStore(config)));
  return { db, deps, events };
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const failureOf = async <A, E>(effect: Effect.Effect<A, E>): Promise<string> => {
  const exit = await Effect.runPromiseExit(effect);
  expect(exit._tag).toBe("Failure");
  return JSON.stringify(exit);
};

const arm = (factoryId: string, slug: string, configJson = "{}") => ({ factoryId, slug, configJson });

describe("bandit use cases", () => {
  it("stamps a new arm with a config hash that ignores key order", async () => {
    const { db, deps, events } = await setup();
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
    db.raw.close();
  });

  it("refuses an arm whose config is not a JSON object, or without a slug", async () => {
    const { db, deps } = await setup();
    expect(await failureOf(createBanditArm.run(deps, arm("f1", "a", "not json")))).toContain(
      "configJson must be valid JSON object",
    );
    for (const configJson of ["[1,2]", "null", "7"]) {
      expect(await failureOf(createBanditArm.run(deps, arm("f1", "a", configJson)))).toContain(
        "configJson must be a JSON object",
      );
    }
    expect(await failureOf(createBanditArm.run(deps, arm("f1", "  ")))).toContain("factoryId and slug are required");
    db.raw.close();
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
    const create = (settings: object, factoryId = "articles") => {
      const configJson = JSON.stringify(settings);
      return run(createBanditArm.run(deps, arm(factoryId, "a", configJson)).pipe(Effect.match({ onSuccess: () => "created", onFailure: ({ code, message }) => `${code}: ${message}` })));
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
    db.raw.close();
  });

  it("judges kill-and-spawn per factory, so arms of different factories never compete", async () => {
    const { db, deps } = await setup();
    for (const [factoryId, slug] of [["f1", "a"], ["f1", "b"], ["f2", "c"]] as const) {
      await run(createBanditArm.run(deps, arm(factoryId, slug)));
    }
    const all = await run(listBandits.run(deps, {}));
    expect(Object.keys(all.killAndSpawn).sort()).toEqual(["f1", "f2"]);
    const leadersByFactory = all.arms.filter((a) => a.isLeader).map((a) => a.factory_id).sort();
    expect(leadersByFactory).toEqual(["f1", "f2"]);
    expect(all.metrics).toEqual([]);

    const one = await run(listBandits.run(deps, { factoryId: "f1" }));
    expect(one.arms.map((a) => a.slug).sort()).toEqual(["a", "b"]);
    expect("leaderArmId" in one.killAndSpawn).toBe(true);
    db.raw.close();
  });

  it("selects only active arms and reports not_found when there are none", async () => {
    const { db, deps } = await setup();
    const created = await run(createBanditArm.run(deps, arm("f1", "only")));
    const selected = await run(selectBanditArm.run(deps, { factoryId: "f1", seed: 7, pacingEnabled: false }));
    expect(selected.selected.arm.id).toBe(created.arm.id);
    expect(await run(deps.instrumentation.countsByType())).toContainEqual({ event_type: "bandit_arm_selected", cnt: 1 });

    await run(setBanditArmStatus.run(deps, { armId: created.arm.id, status: "retired" }));
    expect(await failureOf(selectBanditArm.run(deps, { factoryId: "f1", pacingEnabled: false }))).toContain(
      "No active bandit arms",
    );
    expect(await failureOf(setBanditArmStatus.run(deps, { armId: "missing", status: "active" }))).toContain("not_found");
    db.raw.close();
  });

  it("with pacing on, never selects an arm whose provider is at its reserve floor", async () => {
    const { db, deps } = await setup();
    await run(createBanditArm.run(deps, arm("f1", "claude-writer")));
    const codex = await run(createBanditArm.run(deps, arm("f1", "codex-writer")));
    await run(upsertProviderQuota.run(deps, { providerId: "claude", weeklyRemainingPct: 0 }));
    for (let seed = 1; seed <= 20; seed += 1) {
      const paced = await run(selectBanditArm.run(deps, { factoryId: "f1", seed, pacingEnabled: true }));
      expect(paced.selected.arm.id).toBe(codex.arm.id);
    }
    await run(upsertProviderQuota.run(deps, { providerId: "codex", weeklyRemainingPct: 0 }));
    expect(await failureOf(selectBanditArm.run(deps, { factoryId: "f1", seed: 1, pacingEnabled: true }))).toContain(
      "every provider is at its reserve floor",
    );
    db.raw.close();
  });

  it("follows the live pacing setting when the request does not say", async () => {
    const pacingOn = { ...defaultFactorifyConfig, providerPacing: { ...defaultFactorifyConfig.providerPacing, enabled: true } };
    const { db, deps } = await setup(pacingOn);
    await run(createBanditArm.run(deps, arm("f1", "claude-writer")));
    await run(upsertProviderQuota.run(deps, { providerId: "claude", weeklyRemainingPct: 0 }));
    expect(await failureOf(selectBanditArm.run(deps, { factoryId: "f1", seed: 1 }))).toContain("reserve floor");
    db.raw.close();
  });

  it("lists every provider quota with its pacing weight", async () => {
    const { db, deps } = await setup();
    const upserted = await run(upsertProviderQuota.run(deps, { providerId: "claude", weeklyRemainingPct: 0 }));
    expect(upserted.weight.status).toBe("paused_floor");
    const listed = await run(listProviderQuotas.run(deps, {}));
    expect(listed.quotas.map((q) => q.provider_id)).toEqual(["claude"]);
    expect(listed.weights.map((w) => w.status)).toEqual(["paused_floor"]);
    db.raw.close();
  });

  it("names the funnel stage that loses the most and phrases it for GEPA", async () => {
    const input = await run(
      decodeUseCaseInput(evaluateFunnel.id, evaluateFunnel.input, {
        funnel: {
          id: "f",
          name: "Funnel",
          entryMetricKey: "impressions",
          steps: [
            { stageId: "hook", metricKey: "views", label: "Hook" },
            { stageId: "cta", metricKey: "clicks", label: "CTA" },
          ],
        },
        metrics: { impressions: 1000, views: 50, clicks: 40 },
      }),
    );
    const out = await run(evaluateFunnel.run({}, input));
    expect(out.gepaFeedback).toContain("Bottleneck stage: hook");
  });
});
