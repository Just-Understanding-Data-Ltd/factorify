import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { failureOf, parseJson, run, tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConfigStore } from "../../platform/config-store";
import { openUseCaseTestDeps } from "../../platform/testing";
import { registerVerticalPlugin } from "../../workflows/plugins";
import { factory, later, T0 } from "../../workflows/run-workflow/testing";
import { getPacing, setBanditArmStatus, setPacing } from "./use-cases";

const HOUR_MS = 60 * 60_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => void vi.useRealTimers());

/** A control plane with a config.toml of its own, and a factory with an arm for each of two agents. */
const setup = async () => {
  const configPath = join(tempDir(), "config.toml");
  const test = await run(openUseCaseTestDeps(await run(createConfigStore(configPath))));
  const { db, deps } = test;
  await run(
    registerVerticalPlugin(db, {
      id: "news",
      name: "News",
      version: "1",
      rubrics: [{ id: "rb", name: "Rubric", version: "1", passThreshold: 80, criteriaJson: '["clear"]' }],
      factories: [factory("news")],
      arms: ["claude", "codex"].map((provider) => ({ id: provider, factoryId: "news", slug: provider, status: "active", configJson: JSON.stringify({ provider }) })),
    }),
  );
  /** A worker tells what is left of an agent's week, of which half is still to come. */
  const tell = (providerId: string, remainingPct: number) =>
    run(
      deps.providerCredentials.updateOAuthFlowFromWorker({
        workerId: "w1",
        providerLimits: [{ providerId, limits: [{ name: "Weekly", periodMinutes: 7 * 24 * 60, remainingPct, resetsAt: new Date(T0 + 84 * HOUR_MS).toISOString() }] }],
      }),
    );
  /** Push a run that names no arm, and give what its manifest says. */
  const push = async (title: string) => {
    await run(deps.queueAndon.pushBatch("default", { factoryId: "news", items: [{ title, payloadJson: "{}" }] }));
    return parseJson(String(db.raw.prepare("SELECT manifest_json FROM factory_runs WHERE title = ?").get(title)?.["manifest_json"]));
  };
  return { ...test, configPath, tell, push };
};

describe("the switch of pacing", () => {
  // @spec INV-DISPATCH-092
  it("counts from the next run on, and is kept in config.toml", async () => {
    const { deps, configPath, tell, push, auditFor, events } = await setup();
    await tell("claude", 2);
    expect(await push("before")).toMatchObject({ armId: "claude" });

    expect(await run(setPacing.run(deps, { enabled: true }))).toEqual({ ok: true, enabled: true });
    expect(await push("on")).toMatchObject({ armId: "codex", armPacing: { multiplier: 1, leftOut: ["claude"] } });
    expect((await run(createConfigStore(configPath))).getConfig().providerPacing.enabled).toBe(true);
    expect(readFileSync(configPath, "utf8")).toMatch(/\[provider_pacing\][^[]*\nenabled = true\n/);

    await run(setPacing.run(deps, { enabled: false }));
    expect(await push("off")).not.toHaveProperty("armPacing");
    expect(auditFor("provider_pacing")).toEqual(["config.updated", "config.updated"]);
    expect(events.filter(({ type }) => type === "bandit.updated").map(({ payload }) => payload)).toEqual([{ pacing: true }, { pacing: false }]);
  });

  // @spec INV-DISPATCH-092
  it("stays as it was when config.toml cannot be written, and says why", async () => {
    const { deps, configPath, tell, push, auditFor, events } = await setup();
    await tell("claude", 2);
    rmSync(configPath);
    mkdirSync(configPath);
    const refusal = await failureOf(setPacing.run(deps, { enabled: true }));
    expect(refusal.code).toBe("external_error");
    expect(refusal.message).toMatch(/^Pacing stays off, because config\.toml cannot be written: EISDIR/);
    expect(await run(getPacing.run(deps, {}))).toMatchObject({ enabled: false });
    expect(await push("after")).not.toHaveProperty("armPacing");
    expect(auditFor("provider_pacing")).toEqual([]);
    expect(events.filter(({ type }) => type === "bandit.updated")).toEqual([]);
  });
});

describe("what is told of pacing", () => {
  it("is what it does to the arms of each agent whose limits are known, also while it is off", async () => {
    const { deps, tell } = await setup();
    expect(await run(getPacing.run(deps, {}))).toEqual({ enabled: false, reserveFloorPct: 5, providers: [] });
    await tell("claude", 90);
    await tell("codex", 4);
    const providers = [
      { providerId: "claude", paces: [{ models: null, effect: "more" }] },
      { providerId: "codex", paces: [{ models: null, effect: "left_out", until: new Date(T0 + 84 * HOUR_MS).toISOString() }] },
    ];
    expect(await run(getPacing.run(deps, {}))).toMatchObject({ enabled: false, providers });
    await run(setPacing.run(deps, { enabled: true }));
    expect(await run(getPacing.run(deps, {}))).toMatchObject({ enabled: true, providers });

    // Of an agent that no worker has told of for an hour nothing is known now.
    later(HOUR_MS - 60_000);
    await tell("codex", 4);
    later(60_000);
    expect((await run(getPacing.run(deps, {}))).providers.map(({ providerId }) => providerId)).toEqual(["codex"]);
  });

  it("is nothing where no factory has some active arms that use up an agent's limits and some that do not", async () => {
    const { db, deps, tell } = await setup();
    const told = () => run(getPacing.run(deps, {}).pipe(Effect.map(({ providers }) => providers.map(({ paces }) => paces.map(({ models }) => models)))));
    await tell("claude", 90);
    await tell("codex", 90);
    expect(await told()).toEqual([[null], [null]]);

    await run(setBanditArmStatus.run(deps, { armId: "codex", status: "candidate" }));
    expect(await told()).toEqual([[], []]);
    const add = (id: string, factoryId: string, config: object) =>
      db.raw.prepare("INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, updated_at) VALUES (?, ?, ?, 'active', ?, 'then')").run(id, factoryId, id, JSON.stringify(config));
    // Another model has the same limit here, and an arm of another factory is no choice for this one.
    add("small", "news", { provider: "claude", model: "small" });
    add("elsewhere", "other", { provider: "codex" });
    expect(await told()).toEqual([[], []]);
    // Nothing is known of Kiro's limits, but its arm does not use up Claude's.
    add("other", "news", { provider: "kiro" });
    expect(await told()).toEqual([[null], []]);
  });
});
