import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { sweepControlPlane } from "@factorify/application/control-plane";
import { boot as bootPlane, postJson, readJson } from "./testing";

const ProviderStatuses = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({
      providerId: Schema.String,
      authMode: Schema.String,
      hasApiKey: Schema.Boolean,
      oauthStatus: Schema.String,
      oauthAccount: Schema.NullOr(Schema.String),
    }),
  ),
});

const OAuthFlow = Schema.Struct({ flow: Schema.Struct({ flowId: Schema.String, status: Schema.String }) });

const worker = { authorization: "Bearer test-worker-secret" };

describe("Separate BYOK Provider Credentials & T3-Style OAuth Setup Flows", () => {
  const boot = () => bootPlane({ dbPath: ":memory:", workerBearerToken: "test-worker-secret" });

  it("encrypts BYOK keys separately, never leaks plaintext to browser API, enforces Bearer token for worker resolve, and drives OAuth login flows", async () => {
    const { base } = await boot();

    // 1. Default 5 providers seeded in OAuth mode
    const listRes = await fetch(`${base}/v1/providers`);
    expect(listRes.status).toBe(200);
    const listData = await readJson(listRes, ProviderStatuses);
    expect(listData.providers.map((p) => p.providerId)).toEqual(
      expect.arrayContaining(["claude", "codex", "agy", "pi", "openai-compat"]),
    );
    expect(listData.providers.every((p) => p.authMode === "oauth" && !p.hasApiKey)).toBe(true);

    // 2. Save a separate BYOK API key on codex
    const fakeKey = "sk-proj-byok-test-1234567890abcd";
    const updRes = await fetch(`${base}/v1/providers/codex`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ authMode: "api_key", apiKey: fakeKey, defaultModel: "gpt-5.4-codex" }),
    });
    expect(updRes.status).toBe(200);
    const updBody = await readJson(updRes, Schema.Json);
    const updData = Schema.decodeUnknownSync(
      Schema.Struct({
        provider: Schema.Struct({ authMode: Schema.String, hasApiKey: Schema.Boolean, keyHint: Schema.NullOr(Schema.String) }),
      }),
    )(updBody);
    expect(updData.provider.authMode).toBe("api_key");
    expect(updData.provider.hasApiKey).toBe(true);
    expect(updData.provider.keyHint).toContain("abcd");
    expect(JSON.stringify(updBody)).not.toContain(fakeKey);

    // 3. This route returns decrypted keys, so it must stay behind the worker token
    for (const headers of [{}, { Authorization: "Bearer wrong" }]) {
      expect((await postJson(`${base}/v1/workers/credentials/resolve`, { providerId: "codex" }, headers)).status).toBe(401);
    }

    // 4. Authenticated worker resolves decrypted BYOK key
    const authResolve = await postJson(`${base}/v1/workers/credentials/resolve`, { providerId: "codex" }, worker);
    expect(authResolve.status).toBe(200);
    const resolved = await readJson(
      authResolve,
      Schema.Struct({ authMode: Schema.String, apiKey: Schema.optional(Schema.String) }),
    );
    expect(resolved.authMode).toBe("api_key");
    expect(resolved.apiKey).toBe(fakeKey);

    // 5. Add a custom provider instance & delete it
    const addRes = await postJson(`${base}/v1/providers`, {
      providerId: "openrouter-fast",
      displayName: "OpenRouter Fast",
      protocol: "openai-compat",
      authMode: "api_key",
      apiKey: "sk-or-v1-test9999",
      baseUrl: "https://openrouter.ai/api/v1",
      defaultModel: "anthropic/claude-3.5-haiku",
    });
    expect(addRes.status).toBe(201);
    const delRes = await fetch(`${base}/v1/providers/openrouter-fast`, { method: "DELETE" });
    expect(delRes.status).toBe(200);

    // 6. T3-style OAuth sign-in flow: start -> worker poll -> URL/code -> user code -> authenticated
    const startRes = await postJson(`${base}/v1/providers/claude/oauth/start`, { authMethod: "claudeai" });
    expect(startRes.status).toBe(201);
    const { flow } = await readJson(startRes, OAuthFlow);
    expect(flow.status).toBe("pending");

    const poll1 = await postJson(`${base}/v1/workers/oauth/poll`, { workerId: "studio-1" }, worker);
    const pollData1 = await readJson(
      poll1,
      Schema.Struct({ pendingFlows: Schema.Array(Schema.Struct({ flowId: Schema.String })) }),
    );
    expect(pollData1.pendingFlows[0]?.flowId).toBe(flow.flowId);

    await postJson(`${base}/v1/workers/oauth/update`, {
      flowId: flow.flowId,
      status: "awaiting_code",
      signInUrl: "https://claude.ai/oauth/authorize?state=abc",
      detailMessage: "Open claude.ai and paste the one-time code.",
    }, worker);

    const codeRes = await postJson(`${base}/v1/providers/claude/oauth/flows/${flow.flowId}/code`, { code: "ONE_TIME_CODE_123" });
    expect(codeRes.status).toBe(200);

    const poll2 = await postJson(`${base}/v1/workers/oauth/poll`, { workerId: "studio-1" }, worker);
    const pollData2 = await readJson(poll2, Schema.Struct({ submittedCodes: Schema.Json }));
    expect(pollData2.submittedCodes).toEqual([{ flowId: flow.flowId, code: "ONE_TIME_CODE_123" }]);

    await postJson(`${base}/v1/workers/oauth/update`, { flowId: flow.flowId, status: "authenticated", detailMessage: "Signed in" }, worker);

    // Clear BYOK key resets codex back to oauth
    const clearRes = await fetch(`${base}/v1/providers/codex/key`, { method: "DELETE" });
    expect(clearRes.status).toBe(200);
    const cleared = await readJson(
      clearRes,
      Schema.Struct({ provider: Schema.Struct({ authMode: Schema.String, hasApiKey: Schema.Boolean }) }),
    );
    expect(cleared.provider.authMode).toBe("oauth");
    expect(cleared.provider.hasApiKey).toBe(false);
  });
  // Cancelling kills the worker's login CLI, whose close handler then reports a failure.
  it("an ended sign-in flow keeps its final state", async () => {
    const { base } = await boot();
    const update = (body: object) =>
      postJson(`${base}/v1/workers/oauth/update`, body, worker);
    await update({ providerStatuses: [{ providerId: "claude", oauthStatus: "authenticated" }] });

    const startRes = await postJson(`${base}/v1/providers/claude/oauth/start`, {});
    const { flow } = await readJson(startRes, OAuthFlow);
    await postJson(`${base}/v1/workers/oauth/poll`, { workerId: "w1" }, worker);
    expect(
      (await postJson(`${base}/v1/providers/claude/oauth/flows/${flow.flowId}/cancel`, {})).status,
    ).toBe(200);
    await update({ flowId: flow.flowId, status: "failed", detailMessage: "claude sign-in exited with code 1." });

    const after = await readJson(fetch(`${base}/v1/providers/claude/oauth/flows/${flow.flowId}`), OAuthFlow);
    expect(after.flow.status).toBe("cancelled");
    const list = await readJson(fetch(`${base}/v1/providers`), ProviderStatuses);
    expect(list.providers.find((p) => p.providerId === "claude")?.oauthStatus).not.toBe("unauthenticated");

    // Cancelling a flow that already signed in does not rewrite it either.
    const second = await readJson(
      postJson(`${base}/v1/providers/claude/oauth/start`, {}),
      OAuthFlow,
    );
    await update({ flowId: second.flow.flowId, status: "authenticated", detailMessage: "Signed in" });
    const cancelled = await readJson(
      postJson(`${base}/v1/providers/claude/oauth/flows/${second.flow.flowId}/cancel`, {}),
      OAuthFlow,
    );
    expect(cancelled.flow.status).toBe("authenticated");
  });
  // The workbench puts the address into a link.
  it("takes only a web address as the page where an operator signs in", async () => {
    const { base } = await boot();
    const { flow } = await readJson(postJson(`${base}/v1/providers/claude/oauth/start`, {}), OAuthFlow);
    const report = async (signInUrl: string | null) =>
      (await postJson(`${base}/v1/workers/oauth/update`, { flowId: flow.flowId, status: "awaiting_code", signInUrl }, worker)).status;
    for (const address of ["javascript:alert(1)", " JavaScript:alert(1)", "data:text/html,x", "file:///etc/hosts", "claude.ai/login", ""]) {
      expect(await report(address), address).toBe(400);
    }
    const after = await readJson(fetch(`${base}/v1/providers/claude/oauth/flows/${flow.flowId}`), OAuthFlow);
    expect(after.flow.status).toBe("pending");
    for (const address of ["https://claude.ai/oauth/authorize?state=abc", "http://127.0.0.1:1455/login", null]) expect(await report(address)).toBe(200);
  });
  // Its worker asks for sign-ins every few seconds, so one of which nobody has said a word for minutes has ended. The
  // maintenance sweep expires it: reading it writes nothing (INV-DISPATCH-023).
  it("a sign-in flow nobody finished expires", async () => {
    const { srv, base } = await boot();
    const { flow } = await readJson(
      postJson(`${base}/v1/providers/claude/oauth/start`, {}),
      OAuthFlow,
    );
    const old = new Date(Date.now() - 3 * 60_000).toISOString();
    srv.db.raw
      .prepare("UPDATE provider_oauth_flows SET status = 'awaiting_code', updated_at = ? WHERE flow_id = ?")
      .run(old, flow.flowId);
    await Effect.runPromise(sweepControlPlane(srv, new Date()));
    const after = await readJson(fetch(`${base}/v1/providers/claude/oauth/flows/${flow.flowId}`), OAuthFlow);
    expect(after.flow.status).toBe("failed");
    const list = await readJson(fetch(`${base}/v1/providers`), ProviderStatuses);
    expect(list.providers.find((p) => p.providerId === "claude")?.oauthStatus).not.toBe("pending");
  });
  // OpenCode has no harmless way to ask who is signed in, and any other agent may be too slow to answer.
  it("a probe that could not check sign-in does not undo a completed sign-in", async () => {
    const { base } = await boot();
    const update = (body: object) =>
      postJson(`${base}/v1/workers/oauth/update`, body, worker);
    const agy = async () =>
      (await readJson(fetch(`${base}/v1/providers`), ProviderStatuses)).providers.find((p) => p.providerId === "agy");

    await update({ providerStatuses: [{ providerId: "agy", oauthStatus: "authenticated", oauthAccount: "op@example.com" }] });
    await update({ providerStatuses: [{ providerId: "agy", oauthStatus: "unknown", oauthAccount: "agy 1.2 installed (sign-in not checked)" }] });
    expect(await agy()).toMatchObject({ oauthStatus: "authenticated", oauthAccount: "op@example.com" });

    // A definite answer still applies.
    await update({ providerStatuses: [{ providerId: "agy", oauthStatus: "unauthenticated" }] });
    expect((await agy())?.oauthStatus).toBe("unauthenticated");
    await update({ providerStatuses: [{ providerId: "agy", oauthStatus: "unknown" }] });
    expect((await agy())?.oauthStatus).toBe("unknown");
  });
});
