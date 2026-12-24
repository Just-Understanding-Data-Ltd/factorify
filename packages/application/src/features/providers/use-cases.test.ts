import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeAuditLog } from "@domains/audit";
import { makeProviderCredentials } from "@domains/agents";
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
import { execute, failureCode, openUseCaseTestDb, openUseCaseTestDeps } from "../../platform/testing";

const setup = async () => {
  const testDb = await Effect.runPromise(openUseCaseTestDb());
  const cipher = await Effect.runPromise(createSecretsCipher(":memory:"));
  const deps = {
    providerCredentials: makeProviderCredentials(testDb.db.orm, cipher),
    auditLog: makeAuditLog(testDb.db.orm),
    bus: testDb.bus,
  };
  await Effect.runPromise(deps.providerCredentials.ensureDefaults());
  return { ...testDb, deps };
};

describe("provider use cases", () => {
  it("slugs a new provider's id and keeps its key out of every operator response", async () => {
    const { deps, events, auditFor } = await setup();
    const apiKey = "sk-or-v1-secret-1234567890";
    const { provider } = await Effect.runPromise(
      createProvider.run(deps, {
        providerId: "  OpenRouter Fast!! ",
        displayName: "  ",
        protocol: "openai-compat",
        apiKey,
      }),
    );
    expect(provider.providerId).toBe("openrouter-fast");
    expect(provider.displayName).toBe("openrouter-fast");
    expect(provider.authMode).toBe("api_key");
    expect(provider.hasApiKey).toBe(true);
    expect(JSON.stringify(provider)).not.toContain(apiKey);

    const listed = await Effect.runPromise(listProviders.run(deps, {}));
    expect(listed.providers.map((p) => p.providerId)).toContain("openrouter-fast");
    expect(JSON.stringify(listed)).not.toContain(apiKey);

    // Only the worker route decrypts it.
    const resolved = await Effect.runPromise(resolveWorkerCredentials.run(deps, { providerId: "openrouter-fast" }));
    expect(resolved.apiKey).toBe(apiKey);

    const cleared = await Effect.runPromise(clearProviderApiKey.run(deps, { providerId: "openrouter-fast" }));
    expect(cleared.provider).toMatchObject({ authMode: "oauth", hasApiKey: false });
    expect(auditFor("openrouter-fast")).toEqual(["provider.created", "provider.api_key_cleared"]);
    expect(events.filter((e) => e.type === "provider.updated")).toHaveLength(2);
  });

  it("refuses an agent that no worker can run, and names those that one can", async () => {
    const { deps } = await Effect.runPromise(openUseCaseTestDeps());
    const asked = execute(deps, "providers.create", { providerId: "gateway", displayName: "Gateway", protocol: "openai_compat" });
    const { code, message } = await Effect.runPromise(Effect.flip(asked));
    expect(code).toBe("bad_request");
    expect(message).toContain('"openai-compat"');
    expect((await Effect.runPromise(listProviders.run(deps, {}))).providers.map(({ providerId }) => providerId)).not.toContain("gateway");
  });

  it("refuses a provider id with no letters or digits", async () => {
    const { deps } = await setup();
    expect(
      await Effect.runPromise(
        failureCode(createProvider.run(deps, { providerId: "!!!", displayName: "X", protocol: "acp" })),
      ),
    ).toBe("bad_request");
  });

  it("updates a provider's key, and answers not_found for a provider that does not exist", async () => {
    const { deps, auditFor } = await setup();
    const { provider } = await Effect.runPromise(
      updateProvider.run(deps, { providerId: "codex", authMode: "api_key", apiKey: "sk-proj-update-1234567890" }),
    );
    expect(provider).toMatchObject({ authMode: "api_key", hasApiKey: true });
    expect(auditFor("codex")).toEqual(["provider.updated"]);
    expect(
      await Effect.runPromise(failureCode(updateProvider.run(deps, { providerId: "missing", displayName: "M" }))),
    ).toBe("not_found");
    expect(await Effect.runPromise(failureCode(clearProviderApiKey.run(deps, { providerId: "missing" })))).toBe(
      "not_found",
    );
  });

  it("deletes a custom provider but never a built-in one", async () => {
    const { deps, auditFor } = await setup();
    expect(await Effect.runPromise(failureCode(deleteProvider.run(deps, { providerId: "claude" })))).toBe("not_found");
    await Effect.runPromise(createProvider.run(deps, { providerId: "custom", displayName: "Custom", protocol: "acp" }));
    expect(await Effect.runPromise(deleteProvider.run(deps, { providerId: "custom" }))).toEqual({ ok: true });
    expect(auditFor("custom")).toEqual(["provider.created", "provider.deleted"]);
  });

  it("drives a sign-in flow from start through the worker to a code, and a cancel cannot undo the sign-in", async () => {
    const { deps, auditFor } = await setup();
    const { flow } = await Effect.runPromise(startProviderOAuth.run(deps, { providerId: "claude" }));
    expect(flow).toMatchObject({ status: "pending", authMethod: "oauth" });
    expect(auditFor("claude")).toEqual(["provider.oauth_started"]);

    const first = await Effect.runPromise(pollOAuthFlows.run(deps, { workerId: "w1" }));
    expect(first.pendingFlows.map((f) => f.flowId)).toEqual([flow.flowId]);

    await Effect.runPromise(reportOAuthProgress.run(deps, { flowId: flow.flowId, status: "awaiting_code" }));
    const submitted = await Effect.runPromise(
      submitProviderOAuthCode.run(deps, { providerId: "claude", flowId: flow.flowId, code: "ONE_TIME_CODE" }),
    );
    expect(submitted.flow.hasSubmittedCode).toBe(true);
    const second = await Effect.runPromise(pollOAuthFlows.run(deps, { workerId: "w1" }));
    expect(second.submittedCodes).toEqual([{ flowId: flow.flowId, code: "ONE_TIME_CODE" }]);

    await Effect.runPromise(reportOAuthProgress.run(deps, { flowId: flow.flowId, status: "authenticated" }));
    const cancelled = await Effect.runPromise(cancelProviderOAuth.run(deps, { providerId: "claude", flowId: flow.flowId }));
    expect(cancelled.flow.status).toBe("authenticated");
    const read = await Effect.runPromise(getProviderOAuthFlow.run(deps, { providerId: "claude", flowId: flow.flowId }));
    expect(read.flow.status).toBe("authenticated");

    expect(await Effect.runPromise(failureCode(getProviderOAuthFlow.run(deps, { providerId: "claude", flowId: "missing" })))).toBe(
      "not_found",
    );
    expect(
      await Effect.runPromise(failureCode(submitProviderOAuthCode.run(deps, { providerId: "claude", flowId: "missing", code: "x" }))),
    ).toBe("not_found");
    expect(await Effect.runPromise(failureCode(cancelProviderOAuth.run(deps, { providerId: "claude", flowId: "missing" })))).toBe(
      "not_found",
    );
  });
});
