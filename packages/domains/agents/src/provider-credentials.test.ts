import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import type { SecretsCipher } from "@factorify/runtime";
import { Effect } from "effect";
import { minutesAgo, must, openTestDb } from "@factorify/testing/testing";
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
  it.effect("writes nothing when it lists the providers of a database without any", () => Effect.gen(function* () {
    const { db, service } = setup();
    expect(yield* service.listProviders()).toEqual([]);
    expect(db.select().from(providerCredentials).all()).toEqual([]);
  }));

  it.effect("seeds the built-in providers once and keeps an operator's changes on reseed", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    yield* service.updateProvider("codex", { displayName: "My Codex", enabled: false });
    yield* service.ensureDefaults();
    const providers = yield* service.listProviders();
    expect(providers.map((p) => p.providerId).sort()).toEqual(["agy", "claude", "codex", "cursor", "kiro", "openai-compat", "opencode", "pi", "t3"]);
    expect(providers.find((p) => p.providerId === "codex")).toMatchObject({
      displayName: "My Codex",
      enabled: false,
      isBuiltin: true,
    });
  }));

  it.effect("stores only ciphertext and a hint, and decrypts for the worker in api_key mode alone", () => Effect.gen(function* () {
    const { db, service } = setup();
    const apiKey = "sk-live-plaintext-9876";
    const created = yield* service.createProvider({ providerId: "router", displayName: "Router", protocol: "openai-compat", apiKey });
    expect(created).toMatchObject({ authMode: "api_key", hasApiKey: true, keyHint: "••••9876" });
    const stored = db.select().from(providerCredentials).all();
    expect(JSON.stringify(stored)).not.toContain(apiKey);
    expect(JSON.stringify(yield* service.listProviders())).not.toContain(apiKey);
    expect(JSON.stringify(yield* service.listProviders())).not.toContain(PREFIX);

    expect(yield* service.resolveForWorker("router")).toEqual({
      providerId: "router",
      protocol: "openai-compat",
      authMode: "api_key",
      apiKey,
    });
    yield* service.updateProvider("router", { authMode: "oauth" });
    expect(yield* service.resolveForWorker("router")).toEqual({ providerId: "router", protocol: "openai-compat", authMode: "oauth" });
    expect(yield* service.resolveForWorker("nobody")).toEqual({ providerId: "nobody", authMode: "oauth" });
  }));

  it.effect("serves the models a worker last found for each instance, and tells workers which instances there are", () => Effect.gen(function* () {
    const { db, service } = setup();
    yield* service.ensureDefaults();
    yield* service.createProvider({ providerId: "claude-b", displayName: "Claude B", protocol: "claude-agent-rpc", homePath: "/srv/b" });
    yield* service.updateProvider("pi", { enabled: false });
    const instances = () => Effect.map(service.pollOAuthFlowsForWorker("w1"), (poll) => poll.instances ?? []);
    const before = yield* instances();
    expect(before.find(({ providerId }) => providerId === "claude-b")?.protocol).toBe("claude-agent-rpc");
    expect(before.map(({ providerId }) => providerId)).not.toContain("pi");

    const offeredBy = (providerId: string) => Effect.map(service.listProviders(), (rows) => rows.find((view) => view.providerId === providerId)?.offered);
    expect(yield* offeredBy("claude-b")).toBeNull();
    const effort = { id: "effort", label: "Effort", type: "select" as const, role: "reasoning" as const, options: [{ id: "low", label: "low" }] };
    const models = [{ id: "opus", label: "Opus", options: [effort] }, { id: "haiku", label: "Haiku", options: [] }];
    yield* service.updateOAuthFlowFromWorker({ workerId: "w1", providerModels: [{ providerId: "claude-b", models, fallbackOptions: [effort] }] });
    expect(yield* offeredBy("claude-b")).toMatchObject({ models, fallbackOptions: [effort], workerId: "w1" });
    expect(yield* offeredBy("claude")).toBeNull();
    // Otherwise each report would make every worker look again.
    expect(yield* instances()).toEqual(before);

    db.update(providerCredentials).set({ models_json: '{"models":7}' }).run();
    expect(yield* offeredBy("claude-b")).toBeNull();
  }));

  it.effect("reports a duplicate provider as a conflict without the key in the error", () => Effect.gen(function* () {
    const { service } = setup();
    const input = { providerId: "dup", displayName: "Dup", protocol: "acp" as const, apiKey: "sk-dup-secret-1111" };
    yield* service.createProvider(input);
    const exit = yield* Effect.exit(service.createProvider(input));
    expect(JSON.stringify(exit)).toContain('"code":"conflict"');
    expect(JSON.stringify(exit)).not.toContain("sk-dup-secret");
    expect(JSON.stringify(exit)).not.toContain(PREFIX);
  }));

  it.effect("lets a saved key follow a new base URL only when the key is entered again", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.createProvider({
      providerId: "byok",
      displayName: "BYOK",
      protocol: "openai-compat",
      apiKey: "sk-first-key-0001",
      baseUrl: "https://one.example",
    });
    const refused = yield* Effect.exit(service.updateProvider("byok", { baseUrl: "https://two.example" }));
    expect(JSON.stringify(refused)).toContain('"code":"bad_request"');
    expect(yield* service.updateProvider("byok", { baseUrl: null })).toMatchObject({ baseUrl: null });
    // Nor may it follow a first address, as anyone who reaches this could name a server of their own.
    expect((yield* Effect.flip(service.updateProvider("byok", { baseUrl: "https://two.example" }))).code).toBe("bad_request");
    expect((yield* service.resolveForWorker("byok")).baseUrl).toBeUndefined();
    expect(
      yield* service.updateProvider("byok", { baseUrl: "https://two.example", apiKey: "sk-second-key-0002" }),
    ).toMatchObject({ baseUrl: "https://two.example", keyHint: "••••0002" });
    expect(yield* service.updateProvider("missing", { displayName: "M" })).toBeNull();
  }));

  // Workers only look in an agent's own folder, so nothing would ever put right what was known of the other one.
  it.effect("forgets who is signed in when the settings folder or the program changes, and only then", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    const signedIn = { oauthStatus: "authenticated" as const, oauthAccount: "kim@example.com" };
    const nobodyKnows = { oauthStatus: "unknown", oauthAccount: null };
    const report = () => service.updateOAuthFlowFromWorker({ workerId: "w1", providerStatuses: [{ providerId: "claude", ...signedIn }] });
    yield* report();
    expect(yield* service.updateProvider("claude", { defaultModel: "opus", homePath: "" })).toMatchObject(signedIn);
    expect(yield* service.updateProvider("claude", { homePath: "~/.claude-team" })).toMatchObject(nobodyKnows);
    yield* report();
    expect(yield* service.updateProvider("claude", { homePath: "~/.claude-team", enabled: false })).toMatchObject(signedIn);
    expect(yield* service.updateProvider("claude", { binaryPath: "/opt/claude" })).toMatchObject(nobodyKnows);
  }));

  // Antigravity was "acp" before the Agent Client Protocol had providers of its own, and callers still say so.
  it.effect("stores a provider made with the old name of a protocol under the new one", () => Effect.gen(function* () {
    const { service } = setup();
    const provider = yield* service.createProvider({ providerId: "second-agy", displayName: "Second", protocol: "acp" });
    expect(provider.protocol).toBe("agy-stream-json");
  }));

  it.effect("never deletes a built-in provider", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    expect(yield* service.deleteCustomProvider("claude")).toBe(false);
    yield* service.createProvider({ providerId: "custom", displayName: "Custom", protocol: "acp" });
    expect(yield* service.deleteCustomProvider("custom")).toBe(true);
    expect(yield* service.deleteCustomProvider("custom")).toBe(false);
  }));

  it.effect("cancels the provider's earlier flow when a new one starts, and refuses an unknown provider", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    const first = yield* service.startOAuthFlow("claude", "oauth");
    const second = yield* service.startOAuthFlow("claude", "device");
    expect(yield* service.getOAuthFlow(first.flowId)).toMatchObject({ status: "cancelled" });
    const claude = (yield* service.listProviders()).find((p) => p.providerId === "claude");
    expect(claude).toMatchObject({ oauthStatus: "pending", activeOAuthFlow: { flowId: second.flowId } });
    const refused = yield* Effect.exit(service.startOAuthFlow("nobody", "oauth"));
    expect(JSON.stringify(refused)).toContain('"code":"not_found"');
  }));

  it.effect("hands a worker at most four pending flows, each code once, and the flows it must stop", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    const providerIds = ["claude", "codex", "agy", "cursor", "kiro"];
    for (const providerId of providerIds) yield* service.startOAuthFlow(providerId, "oauth");
    const claimed = yield* service.pollOAuthFlowsForWorker("w1");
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
    yield* service.updateOAuthFlowFromWorker({ flowId, status: "awaiting_code" });
    yield* service.submitOAuthCode(flowId, "  CODE-1  ");
    const withCode = yield* service.pollOAuthFlowsForWorker("w1");
    expect([...claimed.pendingFlows, ...withCode.pendingFlows].map((f) => f.providerId).sort()).toEqual(
      [...providerIds].sort(),
    );
    expect(withCode.submittedCodes).toEqual([{ flowId, code: "CODE-1" }]);
    expect((yield* service.pollOAuthFlowsForWorker("w1")).submittedCodes).toEqual([]);

    yield* service.cancelOAuthFlow(flowId);
    expect((yield* service.pollOAuthFlowsForWorker("w1")).cancelledFlowIds).toEqual([flowId]);
    expect((yield* service.pollOAuthFlowsForWorker("w2")).cancelledFlowIds).toEqual([]);
  }));

  // Whichever worker asked first signed in, on a machine that nobody had meant.
  it.effect("leaves a sign-in for the worker that a person chose, and else to the first that asks", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    const chosen = yield* service.startOAuthFlow("claude", "oauth", "w2");
    expect(chosen).toMatchObject({ status: "pending", workerId: "w2" });
    const { flowId } = yield* service.startOAuthFlow("codex", "oauth");
    const given = (workerId: string) => Effect.map(service.pollOAuthFlowsForWorker(workerId), ({ pendingFlows }) => pendingFlows.map((flow) => flow.flowId));
    expect(yield* given("w1")).toEqual([flowId]);
    expect(yield* given("w2")).toEqual([chosen.flowId]);
  }));

  it.effect("keeps an ended flow's final state and a completed sign-in against later reports", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    const flow = yield* service.startOAuthFlow("claude", "oauth");
    yield* service.updateOAuthFlowFromWorker({ flowId: flow.flowId, status: "authenticated" });
    yield* service.updateOAuthFlowFromWorker({ flowId: flow.flowId, status: "failed", detailMessage: "killed" });
    const ended = yield* service.getOAuthFlow(flow.flowId);
    expect(ended?.status).toBe("authenticated");
    expect(ended?.detailMessage).not.toBe("killed");
    expect(yield* service.cancelOAuthFlow(flow.flowId)).toMatchObject({ status: "authenticated" });

    yield* service.updateOAuthFlowFromWorker({
      providerStatuses: [{ providerId: "claude", oauthStatus: "authenticated", oauthAccount: "me@example.com" }],
    });
    yield* service.updateOAuthFlowFromWorker({ providerStatuses: [{ providerId: "claude", oauthStatus: "unknown" }] });
    const claude = (yield* service.listProviders()).find((p) => p.providerId === "claude");
    expect(claude).toMatchObject({ oauthStatus: "authenticated", oauthAccount: "me@example.com", authMode: "oauth" });

    yield* service.updateOAuthFlowFromWorker({
      providerStatuses: [{ providerId: "claude", oauthStatus: "unauthenticated" }],
    });
    const signedOut = (yield* service.listProviders()).find((p) => p.providerId === "claude");
    expect(signedOut).toMatchObject({ oauthStatus: "unauthenticated", oauthAccount: null });
  }));

/** The provider as an operator sees it. */
  const viewOf = (service: ReturnType<typeof setup>["service"], providerId: string) =>
    Effect.map(service.listProviders(), (rows) => must(rows.find((view) => view.providerId === providerId), providerId));
  const status = (providerId: string, oauthStatus: "authenticated" | "unauthenticated" | "unknown", oauthAccount?: string | null) => ({
    providerStatuses: [{ providerId, oauthStatus, ...(oauthAccount === undefined ? {} : { oauthAccount }) }],
  });

  // T3 Code says that it signs in by itself, and after its first turn only that somebody is signed in.
  it.effect("takes nothing for the account that was said before the sign-in changed", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    const after = (oauthStatus: "authenticated" | "unauthenticated" | "unknown", oauthAccount?: string | null) => Effect.gen(function* () {
      yield* service.updateOAuthFlowFromWorker(status("t3", oauthStatus, oauthAccount));
      const known = yield* viewOf(service, "t3");
      return [known.oauthStatus, known.oauthAccount];
    });
    expect(yield* after("unknown", "signs in by itself")).toEqual(["unknown", "signs in by itself"]);
    expect(yield* after("unknown")).toEqual(["unknown", "signs in by itself"]);
    expect(yield* after("authenticated")).toEqual(["authenticated", null]);
    expect(yield* after("authenticated", "me@example.com")).toEqual(["authenticated", "me@example.com"]);
    expect(yield* after("authenticated")).toEqual(["authenticated", "me@example.com"]);
    // Somebody is, and the agent does not say who: not the one from before.
    expect(yield* after("authenticated", null)).toEqual(["authenticated", null]);
    yield* after("authenticated", "me@example.com");
    expect(yield* after("unauthenticated")).toEqual(["unauthenticated", null]);
    expect(yield* after("unknown")).toEqual(["unknown", null]);
  }));

  // It was called signed out after a wrong code, and stayed "pending" for ever after a cancel.
  it.effect.each([
    ["is cancelled", "cancelled"],
    ["fails", "failed"],
  ] as const)("still knows that a provider is signed in when another sign-in %s", ([, end]) => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    yield* service.updateOAuthFlowFromWorker(status("claude", "authenticated", "me@example.com"));
    const { flowId } = yield* service.startOAuthFlow("claude", "oauth");
    expect(yield* viewOf(service, "claude")).toMatchObject({ oauthStatus: "pending", activeOAuthFlow: { flowId }, failedOAuthFlow: null });
    yield* end === "cancelled" ? service.cancelOAuthFlow(flowId) : service.updateOAuthFlowFromWorker({ flowId, status: end });
    expect(yield* viewOf(service, "claude")).toMatchObject({ oauthStatus: "authenticated", oauthAccount: "me@example.com", activeOAuthFlow: null });
  }));

  it.effect("tells why the last sign-in failed, until the next one starts or an hour has passed", () => Effect.gen(function* () {
    const { db, service } = setup();
    yield* service.ensureDefaults();
    const fails = () => Effect.gen(function* () {
      const { flowId } = yield* service.startOAuthFlow("agy", "oauth");
      yield* service.updateOAuthFlowFromWorker({ flowId, status: "failed", detailMessage: "The code was too old." });
      return flowId;
    });
    const flowId = yield* fails();
    expect((yield* viewOf(service, "agy")).failedOAuthFlow).toMatchObject({ flowId, detailMessage: "The code was too old." });
    expect((yield* viewOf(service, "claude")).failedOAuthFlow).toBeNull();
    yield* service.startOAuthFlow("agy", "oauth");
    expect((yield* viewOf(service, "agy")).failedOAuthFlow).toBeNull();

    yield* fails();
    db.update(providerOAuthFlows).set({ updated_at: minutesAgo(61) }).run();
    expect((yield* viewOf(service, "agy")).failedOAuthFlow).toBeNull();
  }));

  // The worker had fetched the code, and the page asked for it again.
  it.effect("goes on saying that it checks a code after its worker has fetched it, until the sign-in ends", () => Effect.gen(function* () {
    const { db, service } = setup();
    yield* service.ensureDefaults();
    const { flowId } = yield* service.startOAuthFlow("agy", "oauth");
    yield* service.pollOAuthFlowsForWorker("w1");
    const hasCode = () => Effect.map(service.getOAuthFlow(flowId), (found) => found?.hasSubmittedCode);
    expect(yield* hasCode()).toBe(false);
    expect(yield* Effect.flip(service.submitOAuthCode(flowId, "CODE-0"))).toMatchObject({ code: "conflict" });
    yield* service.updateOAuthFlowFromWorker({ flowId, status: "awaiting_code" });
    yield* service.submitOAuthCode(flowId, "CODE-1");
    expect(yield* hasCode()).toBe(true);
    expect((yield* service.pollOAuthFlowsForWorker("w1")).submittedCodes).toEqual([{ flowId, code: "CODE-1" }]);
    expect(yield* hasCode()).toBe(true);
    expect(JSON.stringify(db.select().from(providerOAuthFlows).all())).not.toContain("CODE-1");
    yield* service.updateOAuthFlowFromWorker({ flowId, status: "failed" });
    expect(yield* hasCode()).toBe(false);
  }));

  // Such a code was taken, and the page said for ever that it was being checked.
  it.effect("takes no code for a sign-in that has ended, nor for one that shows a code of its own", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    const { flowId } = yield* service.startOAuthFlow("codex", "oauth");
    yield* service.updateOAuthFlowFromWorker({ flowId, status: "awaiting_code", userCode: "ABCD-12345" });
    const refused = yield* Effect.flip(service.submitOAuthCode(flowId, "x"));
    expect(refused.code).toBe("bad_request");
    expect(refused.message).toContain("ABCD-12345");
    yield* service.cancelOAuthFlow(flowId);
    expect(yield* Effect.flip(service.submitOAuthCode(flowId, "x"))).toMatchObject({ code: "conflict" });
    expect(yield* service.getOAuthFlow(flowId)).toMatchObject({ status: "cancelled", hasSubmittedCode: false });
  }));

  it.effect("starts no sign-in that has to be done elsewhere, and says where", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    for (const [providerId, where] of [["pi", "pi auth login"], ["opencode", "opencode auth login"], ["openai-compat", "base URL"]] as const) {
      const refused = yield* Effect.flip(service.startOAuthFlow(providerId, "oauth"));
      expect(refused.code).toBe("bad_request");
      expect(refused.message).toContain(where);
    }
  }));

  it.effect.each([
    ["no worker started it", { status: "pending", created_at: 3, updated_at: 3 }, "No worker started this sign-in"],
    ["its worker is gone", { status: "awaiting_code", worker_id: "w1", created_at: 9, updated_at: 3 }, "stopped answering"],
    ["its worker never said what became of the code", { status: "awaiting_code", worker_id: "w1", submitted_code: "", created_at: 9, updated_at: 3 }, "whether the code was right"],
    ["nobody finished it", { status: "awaiting_code", worker_id: "w1", created_at: 21, updated_at: 0 }, "Nobody finished this sign-in"],
  ] as const)("ends a sign-in by itself when %s, and says so", ([, { created_at, updated_at, ...flow }, why]) => Effect.gen(function* () {
    const { db, service } = setup();
    yield* service.ensureDefaults();
    // An older control plane noted that the provider was signing in, which nobody would have put right.
    db.update(providerCredentials).set({ oauth_status: "pending" }).run();
    const row = createProviderOAuthFlowsFactory({ provider_id: "codex", ...flow, created_at: minutesAgo(created_at), updated_at: minutesAgo(updated_at) });
    db.insert(providerOAuthFlows).values(row).run();
    // Reading changes nothing (INV-DISPATCH-023); the maintenance sweep and the polls of the workers do.
    expect((yield* service.getOAuthFlow(row.flow_id))?.status).toBe(flow.status);
    expect(yield* viewOf(service, "codex")).toMatchObject({ oauthStatus: "pending" });
    yield* service.expireStaleOAuthFlows();
    expect(yield* viewOf(service, "codex")).toMatchObject({ oauthStatus: "unknown", activeOAuthFlow: null, failedOAuthFlow: { flowId: row.flow_id } });
    const ended = yield* service.getOAuthFlow(row.flow_id);
    expect(ended).toMatchObject({ status: "failed", hasSubmittedCode: false });
    expect(ended?.detailMessage).toContain(why);
    expect(ended?.detailMessage).toMatch(/[Ss]tart .*again/);
  }));

  // Some programs wait a quarter of an hour for a person, and the sign-in was given up after ten minutes.
  it.effect("lets a person take a quarter of an hour, for as long as their worker asks", () => Effect.gen(function* () {
    const { db, service } = setup();
    yield* service.ensureDefaults();
    const { flowId } = yield* service.startOAuthFlow("codex", "oauth");
    yield* service.pollOAuthFlowsForWorker("w1");
    const age = (created: number, updated: number) =>
      db.update(providerOAuthFlows).set({ created_at: minutesAgo(created), updated_at: minutesAgo(updated) }).where(eq(providerOAuthFlows.flow_id, flowId)).run();
    const state = () => Effect.map(service.getOAuthFlow(flowId), (found) => found?.status);
    age(16, 1);
    yield* service.pollOAuthFlowsForWorker("w1");
    age(16, 1);
    // Another worker says nothing of this one's program.
    yield* service.pollOAuthFlowsForWorker("w2");
    expect(Date.parse((yield* service.getOAuthFlow(flowId))?.updatedAt ?? "")).toBeLessThan(Date.now() - 50_000);
    yield* service.pollOAuthFlowsForWorker("w1");
    expect(Date.parse((yield* service.getOAuthFlow(flowId))?.updatedAt ?? "")).toBeGreaterThan(Date.now() - 50_000);
    expect(yield* state()).toBe("awaiting_url");

    // Once it has the code, only word of what became of it counts.
    yield* service.updateOAuthFlowFromWorker({ flowId, status: "awaiting_code" });
    yield* service.submitOAuthCode(flowId, "CODE-1");
    yield* service.pollOAuthFlowsForWorker("w1");
    age(16, 3);
    yield* service.pollOAuthFlowsForWorker("w1");
    expect(yield* state()).toBe("failed");
  }));

  it.effect("tells a worker which sign-ins it has under way, for one that was started again to give up", () => Effect.gen(function* () {
    const { service } = setup();
    yield* service.ensureDefaults();
    const { flowId } = yield* service.startOAuthFlow("claude", "oauth");
    const open = (workerId: string) => Effect.map(service.pollOAuthFlowsForWorker(workerId), ({ openFlowIds }) => openFlowIds);
    expect(yield* open("w1")).toEqual([flowId]);
    expect(yield* open("w1")).toEqual([flowId]);
    expect(yield* open("w2")).toEqual([]);
    yield* service.updateOAuthFlowFromWorker({ flowId, status: "authenticated" });
    expect(yield* open("w1")).toEqual([]);
  }));

  // Each look at who is signed in had every worker list every model again.
  it.effect("has the workers look again after a sign-in, and not because one of them looked", () => Effect.gen(function* () {
    const { db, service } = setup();
    yield* service.ensureDefaults();
    db.update(providerCredentials).set({ updated_at: minutesAgo(5) }).run();
    const revisionOf = (providerId: string) =>
      Effect.map(service.pollOAuthFlowsForWorker("w1"), ({ instances }) => instances?.find((instance) => instance.providerId === providerId)?.revision);
    const before = yield* revisionOf("agy");
    yield* service.updateOAuthFlowFromWorker(status("agy", "authenticated", "old@example.com"));
    expect(yield* revisionOf("agy")).toBe(before);

    const { flowId } = yield* service.startOAuthFlow("agy", "oauth");
    yield* service.updateOAuthFlowFromWorker({ flowId, status: "authenticated" });
    expect(yield* revisionOf("agy")).not.toBe(before);
    // Whose account it is now, the worker says next.
    expect(yield* viewOf(service, "agy")).toMatchObject({ oauthStatus: "authenticated", oauthAccount: null });
  }));
});
