import { eq } from "drizzle-orm";
import type { SecretsCipher } from "@factorify/runtime";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { failureOf, minutesAgo, must, openTestDb, run } from "@factorify/testing/testing";
import { makeProviderCredentials } from "./provider-credentials";
import { providerCredentials, providerOAuthFlows } from "./schema";
import { createProviderOAuthFlowsFactory } from "./testing";

const PREFIX = "sealed:";
const cipher: SecretsCipher = {
  encrypt: (plaintext) => `${PREFIX}${Buffer.from(plaintext).toString("base64")}`,
  decrypt: (ciphertext) =>
    ciphertext.startsWith(PREFIX) ? Buffer.from(ciphertext.slice(PREFIX.length), "base64").toString() : null,
  maskKey: (plaintext) => `••••${plaintext.slice(-4)}`,
};

const setup = () => {
  const { db } = openTestDb(providerCredentials, providerOAuthFlows);
  return { db, service: makeProviderCredentials(db, cipher) };
};

describe("provider credentials service", () => {
  it("writes nothing when it lists the providers of a database without any", async () => {
    const { db, service } = setup();
    expect(await run(service.listProviders())).toEqual([]);
    expect(db.select().from(providerCredentials).all()).toEqual([]);
  });

  it("seeds the built-in providers once and keeps an operator's changes on reseed", async () => {
    const { service } = setup();
    await run(service.ensureDefaults());
    await run(service.updateProvider("codex", { displayName: "My Codex", enabled: false }));
    await run(service.ensureDefaults());
    const providers = await run(service.listProviders());
    expect(providers.map((p) => p.providerId).sort()).toEqual(["agy", "claude", "codex", "cursor", "kiro", "openai-compat", "opencode", "pi", "t3"]);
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
    await run(service.ensureDefaults());
    await run(service.createProvider({ providerId: "claude-b", displayName: "Claude B", protocol: "claude-agent-rpc", homePath: "/srv/b" }));
    await run(service.updateProvider("pi", { enabled: false }));
    const instances = () => run(service.pollOAuthFlowsForWorker("w1")).then((poll) => poll.instances ?? []);
    const before = await instances();
    expect(before.find(({ providerId }) => providerId === "claude-b")?.protocol).toBe("claude-agent-rpc");
    expect(before.map(({ providerId }) => providerId)).not.toContain("pi");

    const offeredBy = async (providerId: string) => (await run(service.listProviders())).find((view) => view.providerId === providerId)?.offered;
    expect(await offeredBy("claude-b")).toBeNull();
    const effort = { id: "effort", label: "Effort", type: "select" as const, role: "reasoning" as const, options: [{ id: "low", label: "low" }] };
    const models = [{ id: "opus", label: "Opus", options: [effort] }, { id: "haiku", label: "Haiku", options: [] }];
    await run(service.updateOAuthFlowFromWorker({ workerId: "w1", providerModels: [{ providerId: "claude-b", models, fallbackOptions: [effort] }] }));
    expect(await offeredBy("claude-b")).toMatchObject({ models, fallbackOptions: [effort], workerId: "w1" });
    expect(await offeredBy("claude")).toBeNull();
    // Otherwise each report would make every worker look again.
    expect(await instances()).toEqual(before);

    db.update(providerCredentials).set({ models_json: '{"models":7}' }).run();
    expect(await offeredBy("claude-b")).toBeNull();
  });

  it("reports a duplicate provider as a conflict without the key in the error", async () => {
    const { service } = setup();
    const input = { providerId: "dup", displayName: "Dup", protocol: "acp" as const, apiKey: "sk-dup-secret-1111" };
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
    // Nor may it follow a first address, as anyone who reaches this could name a server of their own.
    expect((await failureOf(service.updateProvider("byok", { baseUrl: "https://two.example" }))).code).toBe("bad_request");
    expect((await run(service.resolveForWorker("byok"))).baseUrl).toBeUndefined();
    expect(
      await run(service.updateProvider("byok", { baseUrl: "https://two.example", apiKey: "sk-second-key-0002" })),
    ).toMatchObject({ baseUrl: "https://two.example", keyHint: "••••0002" });
    expect(await run(service.updateProvider("missing", { displayName: "M" }))).toBeNull();
  });

  // Workers only look in an agent's own folder, so nothing would ever put right what was known of the other one.
  it("forgets who is signed in when the settings folder or the program changes, and only then", async () => {
    const { service } = setup();
    await run(service.ensureDefaults());
    const signedIn = { oauthStatus: "authenticated" as const, oauthAccount: "kim@example.com" };
    const nobodyKnows = { oauthStatus: "unknown", oauthAccount: null };
    const report = () => run(service.updateOAuthFlowFromWorker({ workerId: "w1", providerStatuses: [{ providerId: "claude", ...signedIn }] }));
    await report();
    expect(await run(service.updateProvider("claude", { defaultModel: "opus", homePath: "" }))).toMatchObject(signedIn);
    expect(await run(service.updateProvider("claude", { homePath: "~/.claude-team" }))).toMatchObject(nobodyKnows);
    await report();
    expect(await run(service.updateProvider("claude", { homePath: "~/.claude-team", enabled: false }))).toMatchObject(signedIn);
    expect(await run(service.updateProvider("claude", { binaryPath: "/opt/claude" }))).toMatchObject(nobodyKnows);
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
    await run(service.ensureDefaults());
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
    await run(service.ensureDefaults());
    const providerIds = ["claude", "codex", "agy", "cursor", "kiro"];
    for (const providerId of providerIds) await run(service.startOAuthFlow(providerId, "oauth"));
    const claimed = await run(service.pollOAuthFlowsForWorker("w1"));
    expect(claimed.pendingFlows).toHaveLength(4);
    const protocols: Record<string, string> = {
      claude: "claude-agent-rpc",
      codex: "codex-app-server",
      agy: "agy-stream-json",
      cursor: "cursor-acp",
      kiro: "kiro-acp",
    };
    for (const flow of claimed.pendingFlows) expect(flow.protocol).toBe(protocols[flow.providerId]);

    const flowId = claimed.pendingFlows[0]?.flowId ?? "";
    await run(service.updateOAuthFlowFromWorker({ flowId, status: "awaiting_code" }));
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

  // Whichever worker asked first signed in, on a machine that nobody had meant.
  it("leaves a sign-in for the worker that a person chose, and else to the first that asks", async () => {
    const { service } = setup();
    await run(service.ensureDefaults());
    const chosen = await run(service.startOAuthFlow("claude", "oauth", "w2"));
    expect(chosen).toMatchObject({ status: "pending", workerId: "w2" });
    const { flowId } = await run(service.startOAuthFlow("codex", "oauth"));
    const given = async (workerId: string) => (await run(service.pollOAuthFlowsForWorker(workerId))).pendingFlows.map((flow) => flow.flowId);
    expect(await given("w1")).toEqual([flowId]);
    expect(await given("w2")).toEqual([chosen.flowId]);
  });

  it("keeps an ended flow's final state and a completed sign-in against later reports", async () => {
    const { service } = setup();
    await run(service.ensureDefaults());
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
    expect(signedOut).toMatchObject({ oauthStatus: "unauthenticated", oauthAccount: null });
  });

/** The provider as an operator sees it. */
  const viewOf = async (service: ReturnType<typeof setup>["service"], providerId: string) =>
    must((await run(service.listProviders())).find((view) => view.providerId === providerId), providerId);
  const status = (providerId: string, oauthStatus: "authenticated" | "unauthenticated" | "unknown", oauthAccount?: string | null) => ({
    providerStatuses: [{ providerId, oauthStatus, ...(oauthAccount === undefined ? {} : { oauthAccount }) }],
  });

  // T3 Code says that it signs in by itself, and after its first turn only that somebody is signed in.
  it("takes nothing for the account that was said before the sign-in changed", async () => {
    const { service } = setup();
    await run(service.ensureDefaults());
    const after = async (oauthStatus: "authenticated" | "unauthenticated" | "unknown", oauthAccount?: string | null) => {
      await run(service.updateOAuthFlowFromWorker(status("t3", oauthStatus, oauthAccount)));
      const known = await viewOf(service, "t3");
      return [known.oauthStatus, known.oauthAccount];
    };
    expect(await after("unknown", "signs in by itself")).toEqual(["unknown", "signs in by itself"]);
    expect(await after("unknown")).toEqual(["unknown", "signs in by itself"]);
    expect(await after("authenticated")).toEqual(["authenticated", null]);
    expect(await after("authenticated", "me@example.com")).toEqual(["authenticated", "me@example.com"]);
    expect(await after("authenticated")).toEqual(["authenticated", "me@example.com"]);
    // Somebody is, and the agent does not say who: not the one from before.
    expect(await after("authenticated", null)).toEqual(["authenticated", null]);
    await after("authenticated", "me@example.com");
    expect(await after("unauthenticated")).toEqual(["unauthenticated", null]);
    expect(await after("unknown")).toEqual(["unknown", null]);
  });

  // It was called signed out after a wrong code, and stayed "pending" for ever after a cancel.
  it.each([
    ["is cancelled", "cancelled"],
    ["fails", "failed"],
  ] as const)("still knows that a provider is signed in when another sign-in %s", async (_, end) => {
    const { service } = setup();
    await run(service.ensureDefaults());
    await run(service.updateOAuthFlowFromWorker(status("claude", "authenticated", "me@example.com")));
    const { flowId } = await run(service.startOAuthFlow("claude", "oauth"));
    expect(await viewOf(service, "claude")).toMatchObject({ oauthStatus: "pending", activeOAuthFlow: { flowId }, failedOAuthFlow: null });
    await run(end === "cancelled" ? service.cancelOAuthFlow(flowId) : service.updateOAuthFlowFromWorker({ flowId, status: end }));
    expect(await viewOf(service, "claude")).toMatchObject({ oauthStatus: "authenticated", oauthAccount: "me@example.com", activeOAuthFlow: null });
  });

  it("tells why the last sign-in failed, until the next one starts or an hour has passed", async () => {
    const { db, service } = setup();
    await run(service.ensureDefaults());
    const fails = async () => {
      const { flowId } = await run(service.startOAuthFlow("agy", "oauth"));
      await run(service.updateOAuthFlowFromWorker({ flowId, status: "failed", detailMessage: "The code was too old." }));
      return flowId;
    };
    const flowId = await fails();
    expect((await viewOf(service, "agy")).failedOAuthFlow).toMatchObject({ flowId, detailMessage: "The code was too old." });
    expect((await viewOf(service, "claude")).failedOAuthFlow).toBeNull();
    await run(service.startOAuthFlow("agy", "oauth"));
    expect((await viewOf(service, "agy")).failedOAuthFlow).toBeNull();

    await fails();
    db.update(providerOAuthFlows).set({ updated_at: minutesAgo(61) }).run();
    expect((await viewOf(service, "agy")).failedOAuthFlow).toBeNull();
  });

  // The worker had fetched the code, and the page asked for it again.
  it("goes on saying that it checks a code after its worker has fetched it, until the sign-in ends", async () => {
    const { db, service } = setup();
    await run(service.ensureDefaults());
    const { flowId } = await run(service.startOAuthFlow("agy", "oauth"));
    await run(service.pollOAuthFlowsForWorker("w1"));
    const hasCode = async () => (await run(service.getOAuthFlow(flowId)))?.hasSubmittedCode;
    expect(await hasCode()).toBe(false);
    expect(await failureOf(service.submitOAuthCode(flowId, "CODE-0"))).toMatchObject({ code: "conflict" });
    await run(service.updateOAuthFlowFromWorker({ flowId, status: "awaiting_code" }));
    await run(service.submitOAuthCode(flowId, "CODE-1"));
    expect(await hasCode()).toBe(true);
    expect((await run(service.pollOAuthFlowsForWorker("w1"))).submittedCodes).toEqual([{ flowId, code: "CODE-1" }]);
    expect(await hasCode()).toBe(true);
    expect(JSON.stringify(db.select().from(providerOAuthFlows).all())).not.toContain("CODE-1");
    await run(service.updateOAuthFlowFromWorker({ flowId, status: "failed" }));
    expect(await hasCode()).toBe(false);
  });

  // Such a code was taken, and the page said for ever that it was being checked.
  it("takes no code for a sign-in that has ended, nor for one that shows a code of its own", async () => {
    const { service } = setup();
    await run(service.ensureDefaults());
    const { flowId } = await run(service.startOAuthFlow("codex", "oauth"));
    await run(service.updateOAuthFlowFromWorker({ flowId, status: "awaiting_code", userCode: "ABCD-12345" }));
    const refused = await failureOf(service.submitOAuthCode(flowId, "x"));
    expect(refused.code).toBe("bad_request");
    expect(refused.message).toContain("ABCD-12345");
    await run(service.cancelOAuthFlow(flowId));
    expect(await failureOf(service.submitOAuthCode(flowId, "x"))).toMatchObject({ code: "conflict" });
    expect(await run(service.getOAuthFlow(flowId))).toMatchObject({ status: "cancelled", hasSubmittedCode: false });
  });

  it("starts no sign-in that has to be done elsewhere, and says where", async () => {
    const { service } = setup();
    await run(service.ensureDefaults());
    for (const [providerId, where] of [["pi", "pi auth login"], ["opencode", "opencode auth login"], ["openai-compat", "base URL"]] as const) {
      const refused = await failureOf(service.startOAuthFlow(providerId, "oauth"));
      expect(refused.code).toBe("bad_request");
      expect(refused.message).toContain(where);
    }
  });

  it.each([
    ["no worker started it", { status: "pending", created_at: 3, updated_at: 3 }, "No worker started this sign-in"],
    ["its worker is gone", { status: "awaiting_code", worker_id: "w1", created_at: 9, updated_at: 3 }, "stopped answering"],
    ["its worker never said what became of the code", { status: "awaiting_code", worker_id: "w1", submitted_code: "", created_at: 9, updated_at: 3 }, "whether the code was right"],
    ["nobody finished it", { status: "awaiting_code", worker_id: "w1", created_at: 21, updated_at: 0 }, "Nobody finished this sign-in"],
  ] as const)("ends a sign-in by itself when %s, and says so", async (_, { created_at, updated_at, ...flow }, why) => {
    const { db, service } = setup();
    await run(service.ensureDefaults());
    // An older control plane noted that the provider was signing in, which nobody would have put right.
    db.update(providerCredentials).set({ oauth_status: "pending" }).run();
    const row = createProviderOAuthFlowsFactory({ provider_id: "codex", ...flow, created_at: minutesAgo(created_at), updated_at: minutesAgo(updated_at) });
    db.insert(providerOAuthFlows).values(row).run();
    // Reading changes nothing (INV-DISPATCH-023); the maintenance sweep and the polls of the workers do.
    expect((await run(service.getOAuthFlow(row.flow_id)))?.status).toBe(flow.status);
    expect(await viewOf(service, "codex")).toMatchObject({ oauthStatus: "pending" });
    await run(service.expireStaleOAuthFlows());
    expect(await viewOf(service, "codex")).toMatchObject({ oauthStatus: "unknown", activeOAuthFlow: null, failedOAuthFlow: { flowId: row.flow_id } });
    const ended = await run(service.getOAuthFlow(row.flow_id));
    expect(ended).toMatchObject({ status: "failed", hasSubmittedCode: false });
    expect(ended?.detailMessage).toContain(why);
    expect(ended?.detailMessage).toMatch(/[Ss]tart .*again/);
  });

  // Some programs wait a quarter of an hour for a person, and the sign-in was given up after ten minutes.
  it("lets a person take a quarter of an hour, for as long as their worker asks", async () => {
    const { db, service } = setup();
    await run(service.ensureDefaults());
    const { flowId } = await run(service.startOAuthFlow("codex", "oauth"));
    await run(service.pollOAuthFlowsForWorker("w1"));
    const age = (created: number, updated: number) =>
      db.update(providerOAuthFlows).set({ created_at: minutesAgo(created), updated_at: minutesAgo(updated) }).where(eq(providerOAuthFlows.flow_id, flowId)).run();
    const state = async () => (await run(service.getOAuthFlow(flowId)))?.status;
    age(16, 1);
    await run(service.pollOAuthFlowsForWorker("w1"));
    age(16, 1);
    // Another worker says nothing of this one's program.
    await run(service.pollOAuthFlowsForWorker("w2"));
    expect(Date.parse((await run(service.getOAuthFlow(flowId)))?.updatedAt ?? "")).toBeLessThan(Date.now() - 50_000);
    await run(service.pollOAuthFlowsForWorker("w1"));
    expect(Date.parse((await run(service.getOAuthFlow(flowId)))?.updatedAt ?? "")).toBeGreaterThan(Date.now() - 50_000);
    expect(await state()).toBe("awaiting_url");

    // Once it has the code, only word of what became of it counts.
    await run(service.updateOAuthFlowFromWorker({ flowId, status: "awaiting_code" }));
    await run(service.submitOAuthCode(flowId, "CODE-1"));
    await run(service.pollOAuthFlowsForWorker("w1"));
    age(16, 3);
    await run(service.pollOAuthFlowsForWorker("w1"));
    expect(await state()).toBe("failed");
  });

  it("tells a worker which sign-ins it has under way, for one that was started again to give up", async () => {
    const { service } = setup();
    await run(service.ensureDefaults());
    const { flowId } = await run(service.startOAuthFlow("claude", "oauth"));
    const open = async (workerId: string) => (await run(service.pollOAuthFlowsForWorker(workerId))).openFlowIds;
    expect(await open("w1")).toEqual([flowId]);
    expect(await open("w1")).toEqual([flowId]);
    expect(await open("w2")).toEqual([]);
    await run(service.updateOAuthFlowFromWorker({ flowId, status: "authenticated" }));
    expect(await open("w1")).toEqual([]);
  });

  // Each look at who is signed in had every worker list every model again.
  it("has the workers look again after a sign-in, and not because one of them looked", async () => {
    const { db, service } = setup();
    await run(service.ensureDefaults());
    db.update(providerCredentials).set({ updated_at: minutesAgo(5) }).run();
    const revisionOf = async (providerId: string) =>
      (await run(service.pollOAuthFlowsForWorker("w1"))).instances?.find((instance) => instance.providerId === providerId)?.revision;
    const before = await revisionOf("agy");
    await run(service.updateOAuthFlowFromWorker(status("agy", "authenticated", "old@example.com")));
    expect(await revisionOf("agy")).toBe(before);

    const { flowId } = await run(service.startOAuthFlow("agy", "oauth"));
    await run(service.updateOAuthFlowFromWorker({ flowId, status: "authenticated" }));
    expect(await revisionOf("agy")).not.toBe(before);
    // Whose account it is now, the worker says next.
    expect(await viewOf(service, "agy")).toMatchObject({ oauthStatus: "authenticated", oauthAccount: null });
  });
});
