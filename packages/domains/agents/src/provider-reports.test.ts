import { describe, expect, it } from "@effect/vitest";
import type { ProviderLimit } from "@factorify/provider-core/model";
import { openTestDb } from "@factorify/testing/testing";
import { Effect } from "effect";
import { makeProviderCredentials } from "./provider-credentials";
import { limitAt, listCurrentLimits } from "./provider-reports";
import { providerCredentials, providerOAuthFlows } from "./schema";
import { createProviderCredentialsFactory } from "./testing";

const MINUTE = 60_000;
const NOON = Date.UTC(2027, 2, 1, 12);
const iso = (ms: number) => new Date(ms).toISOString();
const weekly: ProviderLimit = { name: "Weekly", periodMinutes: 7 * 24 * 60, remainingPct: 20, resetsAt: iso(NOON) };

describe("a limit after it was reported", () => {
  it("is as it was until it starts again, and full from then on", () => {
    expect(limitAt(weekly, NOON - 1)).toEqual(weekly);
    expect(limitAt(weekly, NOON)).toEqual({ ...weekly, remainingPct: 100, resetsAt: "2027-03-08T12:00:00.000Z" });
    expect(limitAt(weekly, NOON + 8 * 24 * 60 * MINUTE)).toMatchObject({ remainingPct: 100, resetsAt: "2027-03-15T12:00:00.000Z" });
  });

  it("stays as it was when nobody knows when it starts again", () => {
    const { resetsAt: _, ...untold } = weekly;
    expect(limitAt(untold, NOON)).toEqual(untold);
    expect(limitAt({ ...weekly, resetsAt: "soon" }, NOON)).toMatchObject({ remainingPct: 20 });
  });
});

const setup = () => {
  const { db } = openTestDb(providerCredentials, providerOAuthFlows);
  const service = makeProviderCredentials(db, { encrypt: (text) => text, decrypt: (text) => text, maskKey: () => "" });
  const viewOf = (providerId: string) => Effect.map(service.listProviders(), (rows) => rows.find((view) => view.providerId === providerId));
  const report = (providerId: string, limits: ReadonlyArray<ProviderLimit>) => service.updateOAuthFlowFromWorker({ workerId: "w1", providerLimits: [{ providerId, limits }] });
  return { db, service, viewOf, report };
};
const later: ProviderLimit = { ...weekly, resetsAt: iso(Date.now() + 24 * 60 * MINUTE) };

describe("what is left of a provider's limits", () => {
  it.effect("is what a worker last reported, which is no change of the provider's settings", () => Effect.gen(function* () {
    const { service, viewOf, report } = setup();
    yield* service.ensureDefaults();
    const before = yield* viewOf("claude");
    expect(before?.remaining).toBeNull();
    yield* report("claude", [later]);
    const after = yield* viewOf("claude");
    expect(after?.remaining).toMatchObject({ limits: [later], isCurrent: true });
    expect(Date.parse(after?.remaining?.reportedAt ?? "")).toBeGreaterThan(Date.now() - MINUTE);
    expect(after).toEqual({ ...before, remaining: after?.remaining });
    expect((yield* viewOf("codex"))?.remaining).toBeNull();
    // As when a key pays from now on.
    yield* report("claude", []);
    expect((yield* viewOf("claude"))?.remaining).toMatchObject({ limits: [] });
  }));

  it.effect("is forgotten when the settings folder or the program changes, as another account may be signed in there", () => Effect.gen(function* () {
    const { service, viewOf, report } = setup();
    yield* service.ensureDefaults();
    for (const elsewhere of [{ homePath: "~/.claude-team" }, { binaryPath: "/opt/claude" }]) {
      yield* report("claude", [later]);
      yield* service.updateProvider("claude", { defaultModel: "opus" });
      expect((yield* viewOf("claude"))?.remaining).toMatchObject({ limits: [later] });
      yield* service.updateProvider("claude", elsewhere);
      expect((yield* viewOf("claude"))?.remaining).toBeNull();
    }
  }));

  it.effect("is told as it is now, and says nothing about now once it is an hour old", () => Effect.gen(function* () {
    const { db, viewOf } = setup();
    const reportedAgo = (minutes: number, limits: string) =>
      createProviderCredentialsFactory({ provider_id: `p${minutes}`, limits_json: limits, limits_reported_at: iso(Date.now() - minutes * MINUTE) });
    const startedAgain = JSON.stringify([{ ...weekly, resetsAt: iso(Date.now() - MINUTE) }]);
    db.insert(providerCredentials).values([reportedAgo(5, startedAgain), reportedAgo(59, "[]"), reportedAgo(61, startedAgain), reportedAgo(1, startedAgain.replace("10080", "0"))]).run();
    expect((yield* viewOf("p5"))?.remaining).toMatchObject({ limits: [{ remainingPct: 100 }], isCurrent: true });
    expect((yield* viewOf("p59"))?.remaining).toMatchObject({ isCurrent: true });
    expect((yield* viewOf("p61"))?.remaining).toMatchObject({ limits: [{ remainingPct: 100 }], isCurrent: false });
    expect((yield* viewOf("p1"))?.remaining).toBeNull();
  }));

  it.effect("is listed for the choice of an arm while it is current and the provider is on, with the models that a name may mean", () => Effect.gen(function* () {
    const { db, service, report } = setup();
    yield* service.ensureDefaults();
    const models = [{ id: "opus", label: "Opus", aliases: ["claude-opus-9"] }];
    yield* service.updateOAuthFlowFromWorker({ providerModels: [{ providerId: "claude", models, fallbackOptions: [] }] });
    for (const providerId of ["claude", "codex", "agy"]) yield* report(providerId, providerId === "agy" ? [] : [later]);
    expect(listCurrentLimits(db, Date.now())).toEqual([
      { providerId: "claude", defaultModel: "sonnet", models, limits: [later] },
      { providerId: "codex", defaultModel: "auto", models: [], limits: [later] },
    ]);
    yield* service.updateProvider("codex", { enabled: false });
    expect(listCurrentLimits(db, Date.now()).map(({ providerId }) => providerId)).toEqual(["claude"]);
    expect(listCurrentLimits(db, Date.now() + 61 * MINUTE)).toEqual([]);
  }));
});
