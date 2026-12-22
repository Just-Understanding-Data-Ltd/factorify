import { DatabaseSync } from "node:sqlite";
import { eq, getTableColumns, getTableName } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeProviderCredentials, type ProviderSecretsCipher } from "./provider-credentials";
import { providerCredentials, providerOAuthFlows } from "./schema";
import { createProviderOAuthFlowsFactory } from "./testing";

// The control plane creates these tables with hand-written DDL that drizzle-parity.test.ts holds
// equal to the Drizzle definitions, so a table built from the definitions is the same table.
const createTable = (raw: DatabaseSync, table: SQLiteTable): void => {
  const columns = Object.values(getTableColumns(table)).map((column) => {
    const fallback =
      typeof column.default === "string"
        ? ` DEFAULT '${column.default}'`
        : typeof column.default === "number" || typeof column.default === "boolean"
          ? ` DEFAULT ${Number(column.default)}`
          : "";
    const constraint = column.primary ? " PRIMARY KEY" : column.notNull ? " NOT NULL" : "";
    return `${column.name} ${column.getSQLType()}${constraint}${fallback}`;
  });
  raw.exec(`CREATE TABLE ${getTableName(table)} (${columns.join(", ")})`);
};

const PREFIX = "sealed:";
const cipher: ProviderSecretsCipher = {
  encrypt: (plaintext) => `${PREFIX}${Buffer.from(plaintext).toString("base64")}`,
  decrypt: (ciphertext) =>
    ciphertext.startsWith(PREFIX) ? Buffer.from(ciphertext.slice(PREFIX.length), "base64").toString() : null,
  maskKey: (plaintext) => `••••${plaintext.slice(-4)}`,
};

const setup = () => {
  const raw = new DatabaseSync(":memory:");
  createTable(raw, providerCredentials);
  createTable(raw, providerOAuthFlows);
  const db = drizzle({ client: raw });
  return { db, service: makeProviderCredentials(db, cipher) };
};

const run = Effect.runPromise;

describe("provider credentials service", () => {
  it("seeds the built-in providers once and keeps an operator's changes on reseed", async () => {
    const { service } = setup();
    await run(service.ensureDefaults());
    await run(service.updateProvider("codex", { displayName: "My Codex", enabled: false }));
    await run(service.ensureDefaults());
    const providers = await run(service.listProviders());
    expect(providers.map((p) => p.providerId).sort()).toEqual(["agy", "claude", "codex", "cursor", "kiro", "openai-compat", "opencode", "pi"]);
    expect(providers.find((p) => p.providerId === "codex")).toMatchObject({
      displayName: "My Codex",
      enabled: false,
      isBuiltin: true,
    });
  });

  it("stores only ciphertext and a hint, and decrypts for the worker in api_key mode alone", async () => {
    const { db, service } = setup();
    const apiKey = "sk-live-plaintext-9876";
    const created = await run(
      service.createProvider({ providerId: "router", displayName: "Router", protocol: "openai-compat", apiKey }),
    );
    expect(created).toMatchObject({ authMode: "api_key", hasApiKey: true, keyHint: "••••9876" });
    const stored = db.select().from(providerCredentials).all();
    expect(JSON.stringify(stored)).not.toContain(apiKey);
    expect(JSON.stringify(await run(service.listProviders()))).not.toContain(apiKey);
    expect(JSON.stringify(await run(service.listProviders()))).not.toContain(PREFIX);

    expect(await run(service.resolveForWorker("router"))).toEqual({
      providerId: "router",
      protocol: "openai-compat",
      authMode: "api_key",
      apiKey,
    });
    await run(service.updateProvider("router", { authMode: "oauth" }));
    expect(await run(service.resolveForWorker("router"))).toEqual({ providerId: "router", protocol: "openai-compat", authMode: "oauth" });
    expect(await run(service.resolveForWorker("nobody"))).toEqual({ providerId: "nobody", authMode: "oauth" });
  });

  it("serves the models a worker last found for each instance, and tells workers which instances there are", async () => {
    const { db, service } = setup();
    await run(service.createProvider({ providerId: "claude-b", displayName: "Claude B", protocol: "claude-agent-rpc", homePath: "/srv/b" }));
    await run(service.updateProvider("pi", { enabled: false }));
    const instances = () => run(service.pollOAuthFlowsForWorker("w1")).then((poll) => poll.instances);
    const before = await instances();
    expect(before).toContainEqual({ providerId: "claude-b", protocol: "claude-agent-rpc", revision: expect.any(String) });
    expect(before.map(({ providerId }) => providerId)).not.toContain("pi");

    const offeredBy = async (providerId: string) => (await run(service.listProviders())).find((view) => view.providerId === providerId)?.offered;
    expect(await offeredBy("claude-b")).toBeNull();
    const effort = { id: "effort", label: "Effort", type: "select" as const, role: "reasoning" as const, options: [{ id: "low", label: "low" }] };
    const models = [{ id: "opus", label: "Opus", options: [effort] }, { id: "haiku", label: "Haiku", options: [] }];
    await run(service.updateOAuthFlowFromWorker({ workerId: "w1", providerModels: [{ providerId: "claude-b", models, fallbackOptions: [effort] }] }));
    expect(await offeredBy("claude-b")).toEqual({ models, fallbackOptions: [effort], reportedAt: expect.any(String), workerId: "w1" });
    expect(await offeredBy("claude")).toBeNull();
    // Otherwise each report would make every worker look again.
    expect(await instances()).toEqual(before);

    db.update(providerCredentials).set({ models_json: '{"models":7}' }).run();
    expect(await offeredBy("claude-b")).toBeNull();
  });

  it("reports a duplicate provider as a conflict without the key in the error", async () => {
    const { service } = setup();
    const input = { providerId: "dup", displayName: "Dup", protocol: "acp", apiKey: "sk-dup-secret-1111" };
    await run(service.createProvider(input));
    const exit = await Effect.runPromiseExit(service.createProvider(input));
    expect(JSON.stringify(exit)).toContain('"code":"conflict"');
    expect(JSON.stringify(exit)).not.toContain("sk-dup-secret");
    expect(JSON.stringify(exit)).not.toContain(PREFIX);
  });

  it("lets a saved key follow a new base URL only when the key is entered again", async () => {
    const { service } = setup();
    await run(
      service.createProvider({
        providerId: "byok",
        displayName: "BYOK",
        protocol: "openai-compat",
        apiKey: "sk-first-key-0001",
        baseUrl: "https://one.example",
      }),
    );
    const refused = await Effect.runPromiseExit(service.updateProvider("byok", { baseUrl: "https://two.example" }));
    expect(JSON.stringify(refused)).toContain('"code":"bad_request"');
    expect(await run(service.updateProvider("byok", { baseUrl: null }))).toMatchObject({ baseUrl: null });
    expect(
      await run(service.updateProvider("byok", { baseUrl: "https://two.example", apiKey: "sk-second-key-0002" })),
    ).toMatchObject({ baseUrl: "https://two.example", keyHint: "••••0002" });
    expect(await run(service.updateProvider("missing", { displayName: "M" }))).toBeNull();
  });

  // Antigravity was "acp" before the Agent Client Protocol had providers of its own, and callers still say so.
  it("stores a provider made with the old name of a protocol under the new one", async () => {
    const { service } = setup();
    const provider = await run(service.createProvider({ providerId: "second-agy", displayName: "Second", protocol: "acp" }));
    expect(provider.protocol).toBe("agy-stream-json");
  });

  it("never deletes a built-in provider", async () => {
    const { service } = setup();
    await run(service.ensureDefaults());
    expect(await run(service.deleteCustomProvider("claude"))).toBe(false);
    await run(service.createProvider({ providerId: "custom", displayName: "Custom", protocol: "acp" }));
    expect(await run(service.deleteCustomProvider("custom"))).toBe(true);
    expect(await run(service.deleteCustomProvider("custom"))).toBe(false);
  });

  it("cancels the provider's earlier flow when a new one starts, and refuses an unknown provider", async () => {
    const { service } = setup();
    const first = await run(service.startOAuthFlow("claude", "oauth"));
    const second = await run(service.startOAuthFlow("claude", "device"));
    expect(await run(service.getOAuthFlow(first.flowId))).toMatchObject({ status: "cancelled" });
    const claude = (await run(service.listProviders())).find((p) => p.providerId === "claude");
    expect(claude).toMatchObject({ oauthStatus: "pending", activeOAuthFlow: { flowId: second.flowId } });
    const refused = await Effect.runPromiseExit(service.startOAuthFlow("nobody", "oauth"));
    expect(JSON.stringify(refused)).toContain('"code":"not_found"');
  });

  it("hands a worker at most four pending flows, each code once, and the flows it must stop", async () => {
    const { service } = setup();
    const providerIds = ["claude", "codex", "agy", "pi", "openai-compat"];
    for (const providerId of providerIds) await run(service.startOAuthFlow(providerId, "oauth"));
    const claimed = await run(service.pollOAuthFlowsForWorker("w1"));
    expect(claimed.pendingFlows).toHaveLength(4);
    const protocols: Record<string, string> = {
      claude: "claude-agent-rpc",
      codex: "codex-app-server",
      agy: "agy-stream-json",
      pi: "pi-rpc",
      "openai-compat": "openai-compat",
    };
    for (const flow of claimed.pendingFlows) expect(flow.protocol).toBe(protocols[flow.providerId]);

    const flowId = claimed.pendingFlows[0]?.flowId ?? "";
    await run(service.submitOAuthCode(flowId, "  CODE-1  "));
    const withCode = await run(service.pollOAuthFlowsForWorker("w1"));
    expect([...claimed.pendingFlows, ...withCode.pendingFlows].map((f) => f.providerId).sort()).toEqual(
      [...providerIds].sort(),
    );
    expect(withCode.submittedCodes).toEqual([{ flowId, code: "CODE-1" }]);
    expect((await run(service.pollOAuthFlowsForWorker("w1"))).submittedCodes).toEqual([]);

    await run(service.cancelOAuthFlow(flowId));
    expect((await run(service.pollOAuthFlowsForWorker("w1"))).cancelledFlowIds).toEqual([flowId]);
    expect((await run(service.pollOAuthFlowsForWorker("w2"))).cancelledFlowIds).toEqual([]);
  });

  it("keeps an ended flow's final state and a completed sign-in against later reports", async () => {
    const { service } = setup();
    const flow = await run(service.startOAuthFlow("claude", "oauth"));
    await run(service.updateOAuthFlowFromWorker({ flowId: flow.flowId, status: "authenticated" }));
    await run(service.updateOAuthFlowFromWorker({ flowId: flow.flowId, status: "failed", detailMessage: "killed" }));
    const ended = await run(service.getOAuthFlow(flow.flowId));
    expect(ended?.status).toBe("authenticated");
    expect(ended?.detailMessage).not.toBe("killed");
    expect(await run(service.cancelOAuthFlow(flow.flowId))).toMatchObject({ status: "authenticated" });

    await run(
      service.updateOAuthFlowFromWorker({
        providerStatuses: [{ providerId: "claude", oauthStatus: "authenticated", oauthAccount: "me@example.com" }],
      }),
    );
    await run(
      service.updateOAuthFlowFromWorker({ providerStatuses: [{ providerId: "claude", oauthStatus: "unknown" }] }),
    );
    const claude = (await run(service.listProviders())).find((p) => p.providerId === "claude");
    expect(claude).toMatchObject({ oauthStatus: "authenticated", oauthAccount: "me@example.com", authMode: "oauth" });

    await run(
      service.updateOAuthFlowFromWorker({
        providerStatuses: [{ providerId: "claude", oauthStatus: "unauthenticated" }],
      }),
    );
    const signedOut = (await run(service.listProviders())).find((p) => p.providerId === "claude");
    expect(signedOut).toMatchObject({ oauthStatus: "unauthenticated", oauthAccount: "me@example.com" });
  });

  it("fails a flow untouched for ten minutes and stops showing only a pending provider as pending", async () => {
    const { db, service } = setup();
    await run(service.ensureDefaults());
    const old = new Date(Date.now() - 11 * 60_000).toISOString();
    const stale = createProviderOAuthFlowsFactory({
      provider_id: "codex",
      status: "awaiting_code",
      submitted_code: "LEFT-BEHIND",
      created_at: old,
      updated_at: old,
    });
    // A sign-in the worker confirmed meanwhile is not undone by its stale flow expiring.
    const confirmed = createProviderOAuthFlowsFactory({
      provider_id: "claude",
      status: "awaiting_url",
      created_at: old,
      updated_at: old,
    });
    db.insert(providerOAuthFlows).values([stale, confirmed]).run();
    db.update(providerCredentials)
      .set({ oauth_status: "pending" })
      .where(eq(providerCredentials.provider_id, "codex"))
      .run();
    db.update(providerCredentials)
      .set({ oauth_status: "authenticated" })
      .where(eq(providerCredentials.provider_id, "claude"))
      .run();

    // Reading changes nothing (INV-DISPATCH-023); the maintenance sweep expires the flows.
    expect((await run(service.getOAuthFlow(stale.flow_id)))?.status).toBe("awaiting_code");
    await run(service.expireStaleOAuthFlows());
    const providers = await run(service.listProviders());
    expect(providers.find((p) => p.providerId === "codex")).toMatchObject({
      oauthStatus: "unknown",
      activeOAuthFlow: null,
      offered: null,
    });
    expect(providers.find((p) => p.providerId === "claude")).toMatchObject({ oauthStatus: "authenticated" });
    expect(await run(service.getOAuthFlow(stale.flow_id))).toMatchObject({
      status: "failed",
      hasSubmittedCode: false,
      detailMessage: "Sign-in expired before it finished. Start sign-in again.",
    });
  });
});
