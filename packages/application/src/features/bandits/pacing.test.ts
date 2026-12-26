import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { parseJson, tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { beforeEach } from "vitest";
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
const setup = () => Effect.gen(function* () {
  const configPath = join(tempDir(), "config.toml");
  const test = yield* openUseCaseTestDeps(yield* createConfigStore(configPath));
  const { db, deps } = test;
  yield* registerVerticalPlugin(db, {
    id: "news",
    name: "News",
    version: "1",
    rubrics: [{ id: "rb", name: "Rubric", version: "1", passThreshold: 80, criteriaJson: '["clear"]' }],
    factories: [factory("news")],
    arms: ["claude", "codex"].map((provider) => ({ id: provider, factoryId: "news", slug: provider, status: "active", configJson: JSON.stringify({ provider }) })),
  });
  /** A worker tells what is left of an agent's week, of which half is still to come. */
  const tell = (providerId: string, remainingPct: number) =>
    deps.providerCredentials.updateOAuthFlowFromWorker({
      workerId: "w1",
      providerLimits: [{ providerId, limits: [{ name: "Weekly", periodMinutes: 7 * 24 * 60, remainingPct, resetsAt: new Date(T0 + 84 * HOUR_MS).toISOString() }] }],
    });
  /** Push a run that names no arm, and give what its manifest says. */
  const push = (title: string) => Effect.gen(function* () {
    yield* deps.queueAndon.pushBatch("default", { factoryId: "news", items: [{ title, payloadJson: "{}" }] });
    return parseJson(String(db.raw.prepare("SELECT manifest_json FROM factory_runs WHERE title = ?").get(title)?.["manifest_json"]));
  });
  return { ...test, configPath, tell, push };
});

describe("the switch of pacing", () => {
  // @spec INV-DISPATCH-092
  it.effect("counts from the next run on, and is kept in config.toml", () => Effect.gen(function* () {
    const { deps, configPath, tell, push, auditFor, events } = yield* setup();
    yield* tell("claude", 2);
    expect(yield* push("before")).toMatchObject({ armId: "claude" });

    expect(yield* setPacing.run(deps, { enabled: true })).toEqual({ ok: true, enabled: true, reserveFloorPct: 5 });
    expect(yield* push("on")).toMatchObject({ armId: "codex", armPacing: { multiplier: 1, leftOut: ["claude"] } });
    expect((yield* createConfigStore(configPath)).getConfig().providerPacing.enabled).toBe(true);
    expect(readFileSync(configPath, "utf8")).toMatch(/\[provider_pacing\][^[]*\nenabled = true\n/);

    yield* tell("claude", 15);
    expect(yield* setPacing.run(deps, { enabled: true, reserveFloorPct: 20 })).toEqual({ ok: true, enabled: true, reserveFloorPct: 20 });
    expect(yield* getPacing.run(deps, {})).toMatchObject({ enabled: true, reserveFloorPct: 20 });
    expect(yield* push("higher-reserve")).toMatchObject({ armId: "codex", armPacing: { multiplier: 1, leftOut: ["claude"] } });
    expect((yield* createConfigStore(configPath)).getConfig().providerPacing.reserveFloorPct).toBe(20);

    yield* setPacing.run(deps, { enabled: false });
    expect(yield* push("off")).not.toHaveProperty("armPacing");
    expect(auditFor("provider_pacing")).toEqual(["config.updated", "config.updated", "config.updated"]);
    expect(events.filter(({ type }) => type === "bandit.updated").map(({ payload }) => payload)).toEqual([{ pacing: true }, { pacing: true }, { pacing: false }]);
  }));

  // @spec INV-DISPATCH-092
  it.effect("stays as it was when config.toml cannot be written, and says why", () => Effect.gen(function* () {
    const { deps, configPath, tell, push, auditFor, events } = yield* setup();
    yield* tell("claude", 2);
    rmSync(configPath);
    mkdirSync(configPath);
    const refusal = yield* Effect.flip(setPacing.run(deps, { enabled: true }));
    expect(refusal.code).toBe("external_error");
    expect(refusal.message).toMatch(/^Pacing stays off, because config\.toml cannot be written: EISDIR/);
    expect(yield* getPacing.run(deps, {})).toMatchObject({ enabled: false });
    expect(yield* push("after")).not.toHaveProperty("armPacing");
    expect(auditFor("provider_pacing")).toEqual([]);
    expect(events.filter(({ type }) => type === "bandit.updated")).toEqual([]);
  }));
});

describe("what is told of pacing", () => {
  it.effect("is what it does to the arms of each agent whose limits are known, also while it is off", () => Effect.gen(function* () {
    const { deps, tell } = yield* setup();
    expect(yield* getPacing.run(deps, {})).toEqual({ enabled: false, reserveFloorPct: 5, providers: [] });
    yield* tell("claude", 90);
    yield* tell("codex", 4);
    const providers = [
      { providerId: "claude", paces: [{ models: null, effect: "more" }] },
      { providerId: "codex", paces: [{ models: null, effect: "left_out", until: new Date(T0 + 84 * HOUR_MS).toISOString() }] },
    ];
    expect(yield* getPacing.run(deps, {})).toMatchObject({ enabled: false, providers });
    yield* setPacing.run(deps, { enabled: true });
    expect(yield* getPacing.run(deps, {})).toMatchObject({ enabled: true, providers });

    // Of an agent that no worker has told of for an hour nothing is known now.
    later(HOUR_MS - 60_000);
    yield* tell("codex", 4);
    later(60_000);
    expect((yield* getPacing.run(deps, {})).providers.map(({ providerId }) => providerId)).toEqual(["codex"]);
  }));

  it.effect("is nothing where no factory has some active arms that use up an agent's limits and some that do not", () => Effect.gen(function* () {
    const { db, deps, tell } = yield* setup();
    const told = () => getPacing.run(deps, {}).pipe(Effect.map(({ providers }) => providers.map(({ paces }) => paces.map(({ models }) => models))));
    yield* tell("claude", 90);
    yield* tell("codex", 90);
    expect(yield* told()).toEqual([[null], [null]]);

    yield* setBanditArmStatus.run(deps, { armId: "codex", status: "candidate" });
    expect(yield* told()).toEqual([[], []]);
    const add = (id: string, factoryId: string, config: object) =>
      db.raw.prepare("INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, updated_at) VALUES (?, ?, ?, 'active', ?, 'then')").run(id, factoryId, id, JSON.stringify(config));
    // Another model has the same limit here, and an arm of another factory is no choice for this one.
    add("small", "news", { provider: "claude", model: "small" });
    add("elsewhere", "other", { provider: "codex" });
    expect(yield* told()).toEqual([[], []]);
    // Nothing is known of Kiro's limits, but its arm does not use up Claude's.
    add("other", "news", { provider: "kiro" });
    expect(yield* told()).toEqual([[null], []]);
  }));
});
