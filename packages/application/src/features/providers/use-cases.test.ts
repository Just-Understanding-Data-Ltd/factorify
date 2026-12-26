import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { makeAuditLog } from "@domains/audit";
import { makeProviderCredentials } from "@domains/agents";
import { createConfigStore } from "../../platform/config-store";
import { createSecretsCipher } from "../../platform/db/secrets-crypto";
import {
  cancelProviderOAuth,
  clearProviderApiKey,
  createProvider,
  deleteProvider,
  getProviderOAuthFlow,
  listProviders,
  pollOAuthFlows,
  reportOAuthProgress,
  resolveWorkerCredentials,
  startProviderOAuth,
  submitProviderOAuthCode,
  updateProvider,
} from "./use-cases";
import { execute, failureCode, fixedConfigStore, openUseCaseTestDb, openUseCaseTestDeps } from "../../platform/testing";

const setup = () => Effect.gen(function* () {
  const testDb = yield* openUseCaseTestDb();
  const cipher = yield* createSecretsCipher(":memory:");
  const deps = {
    providerCredentials: makeProviderCredentials(testDb.db.orm, cipher),
    configStore: fixedConfigStore(),
    auditLog: makeAuditLog(testDb.db.orm),
    bus: testDb.bus,
  };
  yield* deps.providerCredentials.ensureDefaults();
  return { ...testDb, deps };
});

describe("provider use cases", () => {
  it.effect("slugs a new provider's id and keeps its key out of every operator response", () => Effect.gen(function* () {
    const { deps, events, auditFor } = yield* setup();
    const apiKey = "sk-or-v1-secret-1234567890";
    const { provider } = yield* createProvider.run(deps, {
      providerId: "  OpenRouter Fast!! ",
      displayName: "  ",
      protocol: "openai-compat",
      apiKey,
    });
    expect(provider.providerId).toBe("openrouter-fast");
    expect(provider.displayName).toBe("openrouter-fast");
    expect(provider.authMode).toBe("api_key");
    expect(provider.hasApiKey).toBe(true);
    expect(JSON.stringify(provider)).not.toContain(apiKey);

    const listed = yield* listProviders.run(deps, {});
    expect(listed.providers.map((p) => p.providerId)).toContain("openrouter-fast");
    expect(JSON.stringify(listed)).not.toContain(apiKey);

    // Only the worker route decrypts it.
    const resolved = yield* resolveWorkerCredentials.run(deps, { providerId: "openrouter-fast" });
    expect(resolved.apiKey).toBe(apiKey);

    const cleared = yield* clearProviderApiKey.run(deps, { providerId: "openrouter-fast" });
    expect(cleared.provider).toMatchObject({ authMode: "oauth", hasApiKey: false });
    expect(auditFor("openrouter-fast")).toEqual(["provider.created", "provider.api_key_cleared"]);
    expect(events.filter((e) => e.type === "provider.updated")).toHaveLength(2);
  }));

  it.effect("refuses an agent that no worker can run, and names those that one can", () => Effect.gen(function* () {
    const { deps } = yield* openUseCaseTestDeps();
    const asked = execute(deps, "providers.create", { providerId: "gateway", displayName: "Gateway", protocol: "openai_compat" });
    const { code, message } = yield* Effect.flip(asked);
    expect(code).toBe("bad_request");
    expect(message).toContain('"openai-compat"');
    expect((yield* listProviders.run(deps, {})).providers.map(({ providerId }) => providerId)).not.toContain("gateway");
  }));

  it.effect("refuses a provider id with no letters or digits", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    expect(
      yield* failureCode(createProvider.run(deps, { providerId: "!!!", displayName: "X", protocol: "acp" })),
    ).toBe("bad_request");
  }));

  it.effect("updates a provider's key, and answers not_found for a provider that does not exist", () => Effect.gen(function* () {
    const { deps, auditFor } = yield* setup();
    const { provider } = yield* updateProvider.run(deps, { providerId: "codex", authMode: "api_key", apiKey: "sk-proj-update-1234567890" });
    expect(provider).toMatchObject({ authMode: "api_key", hasApiKey: true });
    expect(auditFor("codex")).toEqual(["provider.updated"]);
    expect(
      yield* failureCode(updateProvider.run(deps, { providerId: "missing", displayName: "M" })),
    ).toBe("not_found");
    expect(yield* failureCode(clearProviderApiKey.run(deps, { providerId: "missing" }))).toBe(
      "not_found",
    );
  }));

  it.effect("deletes a custom provider but never a built-in one", () => Effect.gen(function* () {
    const { deps, auditFor } = yield* setup();
    expect(yield* failureCode(deleteProvider.run(deps, { providerId: "claude" }))).toBe("not_found");
    yield* createProvider.run(deps, { providerId: "custom", displayName: "Custom", protocol: "acp" });
    expect(yield* deleteProvider.run(deps, { providerId: "custom" })).toEqual({ ok: true });
    expect(auditFor("custom")).toEqual(["provider.created", "provider.deleted"]);
  }));

  it.effect("drives a sign-in flow from start through the worker to a code, and a cancel cannot undo the sign-in", () => Effect.gen(function* () {
    const { deps, auditFor } = yield* setup();
    const { flow } = yield* startProviderOAuth.run(deps, { providerId: "claude" });
    expect(flow).toMatchObject({ status: "pending", authMethod: "oauth" });
    expect(auditFor("claude")).toEqual(["provider.oauth_started"]);

    const first = yield* pollOAuthFlows.run(deps, { workerId: "w1" });
    expect(first.pendingFlows.map((f) => f.flowId)).toEqual([flow.flowId]);

    yield* reportOAuthProgress.run(deps, { flowId: flow.flowId, status: "awaiting_code" });
    const submitted = yield* submitProviderOAuthCode.run(deps, { providerId: "claude", flowId: flow.flowId, code: "ONE_TIME_CODE" });
    expect(submitted.flow.hasSubmittedCode).toBe(true);
    const second = yield* pollOAuthFlows.run(deps, { workerId: "w1" });
    expect(second.submittedCodes).toEqual([{ flowId: flow.flowId, code: "ONE_TIME_CODE" }]);

    yield* reportOAuthProgress.run(deps, { flowId: flow.flowId, status: "authenticated" });
    const cancelled = yield* cancelProviderOAuth.run(deps, { providerId: "claude", flowId: flow.flowId });
    expect(cancelled.flow.status).toBe("authenticated");
    const read = yield* getProviderOAuthFlow.run(deps, { providerId: "claude", flowId: flow.flowId });
    expect(read.flow.status).toBe("authenticated");

    expect(yield* failureCode(getProviderOAuthFlow.run(deps, { providerId: "claude", flowId: "missing" }))).toBe(
      "not_found",
    );
    expect(
      yield* failureCode(submitProviderOAuthCode.run(deps, { providerId: "claude", flowId: "missing", code: "x" })),
    ).toBe("not_found");
    expect(yield* failureCode(cancelProviderOAuth.run(deps, { providerId: "claude", flowId: "missing" }))).toBe(
      "not_found",
    );
  }));
});

describe("what config.toml says of a provider", () => {
  const withFile = () => Effect.gen(function* () {
    const path = join(tempDir(), "config.toml");
    const { deps, auditFor } = yield* openUseCaseTestDeps(yield* createConfigStore(path));
    yield* deps.providerCredentials.ensureDefaults();
    const reserve = (id: string) => Effect.map(listProviders.run(deps, {}), ({ providers }) => providers.find(({ providerId }) => providerId === id)?.reserve);
    return { path, deps, auditFor, reserve, written: () => readFileSync(path, "utf8") };
  });
  const gateway = { providerId: "gateway", displayName: "Gateway", protocol: "openai-compat" as const };

  // @spec INV-DISPATCH-115
  it.effect("is its own reserve, set for it alone and counted at once, until it goes by the one for all again", () => Effect.gen(function* () {
    const { path, deps, auditFor, reserve, written } = yield* withFile();
    expect(yield* reserve("claude")).toEqual({ floorPct: 5, isOwn: false, isKept: false });

    const { provider } = yield* updateProvider.run(deps, { providerId: "claude", reserveFloorPct: 20 });
    expect(provider.reserve).toEqual({ floorPct: 20, isOwn: true, isKept: false });
    expect(yield* reserve("codex")).toMatchObject({ floorPct: 5, isOwn: false });
    expect(written()).toMatch(/\n\[\[providers\]\]\nid = "claude"\nreserve_floor_pct = 20\n/);
    expect((yield* createConfigStore(path)).getConfig().providers).toEqual([{ id: "claude", reserveFloorPct: 20, stopAtReserve: false }]);
    expect(auditFor("claude")).toEqual(["provider.updated", "provider.reserve_set"]);

    yield* updateProvider.run(deps, { providerId: "claude", defaultModel: "opus" });
    expect(yield* reserve("claude")).toMatchObject({ floorPct: 20 });
    yield* updateProvider.run(deps, { providerId: "claude", reserveFloorPct: null });
    expect(yield* reserve("claude")).toMatchObject({ floorPct: 5, isOwn: false });
    expect(yield* failureCode(updateProvider.run(deps, { providerId: "missing", reserveFloorPct: 20 }))).toBe("not_found");
    expect(written()).not.toContain("missing");
    expect(yield* failureCode(execute(deps, "providers.update", { providerId: "claude", reserveFloorPct: 100 }))).toBe("bad_request");
  }));

  // @spec INV-DISPATCH-115
  it.effect("can be one that nobody may use, by itself or with its size, and at once", () => Effect.gen(function* () {
    const { deps, auditFor, reserve, written } = yield* withFile();
    const both = yield* updateProvider.run(deps, { providerId: "claude", reserveFloorPct: 60, stopAtReserve: true });
    expect(both.provider.reserve).toEqual({ floorPct: 60, isOwn: true, isKept: false, stops: true });
    expect(written()).toMatch(/\nid = "claude"\n(?:.*\n)?stop_at_reserve = true\n/);
    yield* updateProvider.run(deps, { providerId: "claude", stopAtReserve: false });
    expect(yield* reserve("claude")).toEqual({ floorPct: 60, isOwn: true, isKept: false });
    expect(auditFor("claude").filter((action) => action === "provider.reserve_set")).toHaveLength(2);
  }));

  // @spec INV-DISPATCH-115
  it.effect("starts as a block when the provider is registered, and goes when it is removed", () => Effect.gen(function* () {
    const { deps, written } = yield* withFile();
    const before = written();
    yield* createProvider.run(deps, gateway);
    expect(written()).toMatch(/\n\[\[providers\]\]\nid = "gateway"\n# reserve_floor_pct/);
    yield* deleteProvider.run(deps, { providerId: "gateway" });
    expect(written()).toBe(before);
  }));

  it.effect("does not keep a provider from being registered when the file cannot be written, but says that a reserve was not set", () => Effect.gen(function* () {
    const { path, deps, reserve } = yield* withFile();
    rmSync(path);
    mkdirSync(path);
    expect((yield* createProvider.run(deps, gateway)).provider.providerId).toBe("gateway");
    const refusal = yield* Effect.flip(updateProvider.run(deps, { providerId: "gateway", reserveFloorPct: 20 }));
    expect(refusal.message).toMatch(/^The reserve of "gateway" stays as it was, because config\.toml cannot be written/);
    expect(yield* reserve("gateway")).toMatchObject({ isOwn: false });
  }));
});
