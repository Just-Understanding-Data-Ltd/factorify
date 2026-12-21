import { Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import mcp from "./index";

const makeCtx = () => {
  const pending: Promise<void>[] = [];
  return {
    ctx: {
      waitUntil: (promise: Promise<void>) => {
        pending.push(promise);
      },
    },
    flush: () => Promise.all(pending),
  };
};

const makeEnv = (
  fetch: (request: Request) => Promise<Response>,
  appUrl = "https://app.example.test",
) => ({ APP_URL: appUrl, API: { fetch } });

const decodeToolCall = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      result: Schema.optional(
        Schema.Struct({
          isError: Schema.optional(Schema.Boolean),
          content: Schema.optional(Schema.Array(Schema.Struct({ text: Schema.String }))),
        }),
      ),
    }),
  ),
);
const readToolCall = async (response: Response) =>
  decodeToolCall(await response.text());

describe("MCP worker", () => {
  it("skips redundant /api/identity pre-flight and propagates W3C trace headers", async () => {
    const calls: { url: string; headers: Headers }[] = [];
    const fetchMock = vi.fn(async (req: Request) => {
      calls.push({ url: req.url, headers: new Headers(req.headers) });
      if (req.url.includes("/api/capabilities")) {
        return Response.json([
          {
            id: "getCreditAccount",
            command: "credits balance",
            method: "GET",
            path: "/api/organizations/:tenantId/credits",
            access: "member",
            status: "allowed",
            effects: {
              readOnly: true,
              billable: false,
              destructive: false,
              idempotent: true,
            },
            surfaces: ["api", "sdk", "cli", "mcp"],
          },
        ]);
      }
      return Response.json({ tenantId: "org-1", balance: 42 });
    });

    const env = makeEnv(fetchMock);

    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const tracestate = "vendor=value";
    const { ctx, flush } = makeCtx();

    const response = await mcp.fetch(
      new Request("https://app.example.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer org_test_key",
          traceparent,
          tracestate,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "credits_getCreditAccount",
            arguments: { tenantId: "org-1" },
          },
        }),
      }),
      env,
      ctx,
    );
    await flush();

    expect(response.status).toBe(200);
    // Must NEVER call /api/identity; only /api/capabilities + downstream tool endpoint.
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/api/capabilities",
      "/api/organizations/org-1/credits",
    ]);
    for (const call of calls) {
      expect(call.headers.get("traceparent")).toBe(traceparent);
      expect(call.headers.get("tracestate")).toBe(tracestate);
    }
  });

  it("returns 401 with WWW-Authenticate directly when /api/capabilities rejects auth", async () => {
    const fetchMock = vi.fn(
      async () => new Response("Unauthorized", { status: 401 }),
    );
    const env = makeEnv(fetchMock);
    const { ctx, flush } = makeCtx();

    const response = await mcp.fetch(
      new Request("https://app.example.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
      ctx,
    );
    await flush();

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      "https://app.example.test/.well-known/oauth-protected-resource/mcp",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects dot-segment, slash, percent, empty, and control-character path parameter injection", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (req: Request) => {
      calls.push(new URL(req.url).pathname);
      if (req.url.includes("/api/capabilities")) {
        return Response.json([
          {
            id: "getWorkspace",
            command: "workspace get",
            method: "GET",
            path: "/api/organizations/:tenantId/workspaces/:id",
            access: "member",
            status: "allowed",
            effects: {
              readOnly: true,
              billable: false,
              destructive: false,
              idempotent: true,
            },
            surfaces: ["api", "sdk", "cli", "mcp"],
          },
        ]);
      }
      return Response.json({ id: "unexpected" });
    });

    const env = makeEnv(fetchMock, "https://app.example.test/");

    for (const badId of [
      "..",
      ".",
      "",
      "a/b",
      "a\\b",
      "a%2fb",
      "bad\nid",
      "\ud800",
      "bad\udfffid",
    ]) {
      calls.length = 0;
      const { ctx, flush } = makeCtx();
      const response = await mcp.fetch(
        new Request("https://app.example.test/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            origin: "https://app.example.test",
            authorization: "Bearer org_test_key",
            traceparent: "malformed-traceparent",
            tracestate: "x".repeat(600),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "workspace_getWorkspace",
              arguments: { tenantId: "org-1", id: badId },
            },
          }),
        }),
        env,
        ctx,
      );
      await flush();
      expect(response.status).toBe(200);
      const body = await readToolCall(response);
      expect(body.result?.isError).toBe(true);
      // Only /api/capabilities should be called; the forged path must never hit env.API.
      expect(calls).toEqual(["/api/capabilities"]);
    }
  });

  it("validates Origin against normalized APP_URL origin and strips invalid trace headers", async () => {
    const seenHeaders: Headers[] = [];
    const fetchMock = vi.fn(async (req: Request) => {
      seenHeaders.push(new Headers(req.headers));
      return Response.json([]);
    });
    const env = makeEnv(fetchMock, "https://app.example.test/trailing/");

    const { ctx: ctxBad, flush: flushBad } = makeCtx();
    const rejected = await mcp.fetch(
      new Request("https://app.example.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example.test",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
      ctxBad,
    );
    await flushBad();
    expect(rejected.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();

    const { ctx: ctxOk, flush: flushOk } = makeCtx();
    const accepted = await mcp.fetch(
      new Request("https://app.example.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          origin: "https://app.example.test",
          traceparent: "not-a-valid-traceparent",
          tracestate: "vendor=1",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
      ctxOk,
    );
    await flushOk();
    expect(accepted.status).toBe(200);
    expect(seenHeaders[0]?.get("traceparent")).toBeNull();
    expect(seenHeaders[0]?.get("tracestate")).toBeNull();
  });

  it("enforces and auto-fills pinned tenantId and workspaceId inside nested args.body", async () => {
    const forwardedBodies: Array<{ url: string; body: string }> = [];
    const fetchMock = vi.fn(async (req: Request) => {
      if (req.url.includes("/api/capabilities")) {
        return Response.json([
          {
            id: "createInvitation",
            command: "members invite",
            method: "POST",
            path: "/api/organizations/:tenantId/invitations",
            access: "admin",
            status: "allowed",
            effects: {
              readOnly: false,
              billable: false,
              destructive: false,
              idempotent: false,
            },
            surfaces: ["api", "sdk", "cli", "mcp"],
          },
        ]);
      }
      forwardedBodies.push({ url: req.url, body: await req.text() });
      return Response.json({ id: "inv-1" });
    });

    const env = makeEnv(fetchMock);

    // 1. Mismatched args.body.workspaceId against pinned ?workspaceId=ws-pinned is rejected with 400.
    const { ctx: ctxMismatch, flush: flushMismatch } = makeCtx();
    const mismatchRes = await mcp.fetch(
      new Request(
        "https://app.example.test/mcp?tenantId=org-pinned&workspaceId=ws-pinned",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: "Bearer org_test_key",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "members_createInvitation",
              arguments: {
                body: {
                  email: "user@example.test",
                  workspaceId: "ws-foreign",
                },
              },
            },
          }),
        },
      ),
      env,
      ctxMismatch,
    );
    await flushMismatch();
    expect(mismatchRes.status).toBe(200);
    const mismatchPayload = await readToolCall(mismatchRes);
    expect(mismatchPayload.result?.isError).toBe(true);
    expect(mismatchPayload.result?.content?.[0]?.text).toContain('"status":400');
    expect(forwardedBodies).toHaveLength(0);

    // 2. Omitted args.body.workspaceId is auto-filled from pinned ?workspaceId=ws-pinned.
    const { ctx: ctxAuto, flush: flushAuto } = makeCtx();
    const autoRes = await mcp.fetch(
      new Request(
        "https://app.example.test/mcp?tenantId=org-pinned&workspaceId=ws-pinned",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: "Bearer org_test_key",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "members_createInvitation",
              arguments: {
                body: {
                  email: "user@example.test",
                },
              },
            },
          }),
        },
      ),
      env,
      ctxAuto,
    );
    await flushAuto();
    expect(autoRes.status).toBe(200);
    expect(forwardedBodies).toHaveLength(1);
    const [forwarded] = forwardedBodies;
    expect(new URL(forwarded?.url ?? "").pathname).toBe(
      "/api/organizations/org-pinned/invitations",
    );
    expect(JSON.parse(forwarded?.body ?? "")).toEqual({
      email: "user@example.test",
      workspaceId: "ws-pinned",
    });
  });
  // The handler never checked arguments against the tool's input schema, so flattened
  // `{tenantId, id, maxConcurrency}` dropped maxConcurrency and sent an empty PATCH body.
  it("rejects unknown top-level arguments and a missing required body before forwarding", async () => {
    const forwarded: string[] = [];
    const env = makeEnv(async (req: Request) => {
      if (req.url.includes("/api/capabilities")) {
        return Response.json([
          {
            id: "queues_update",
            command: "queues update",
            method: "PATCH",
            path: "/api/organizations/:tenantId/queues/:id",
            access: "admin",
            status: "allowed",
            effects: {
              readOnly: false,
              billable: false,
              destructive: false,
              idempotent: true,
            },
            surfaces: ["api", "sdk", "cli", "mcp"],
          },
        ]);
      }
      forwarded.push(await req.text());
      return Response.json({ id: "queue-1" });
    });
    const callUpdate = async (args: Record<string, string | number | Record<string, number>>) => {
      const { ctx, flush } = makeCtx();
      const response = await mcp.fetch(
        new Request("https://app.example.test/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: "Bearer org_test_key",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "queues_queues_update", arguments: args },
          }),
        }),
        env,
        ctx,
      );
      await flush();
      return readToolCall(response);
    };

    const flattened = await callUpdate({ tenantId: "org-1", id: "queue-1", maxConcurrency: 5 });
    expect(flattened.result?.isError).toBe(true);
    expect(flattened.result?.content?.[0]?.text).toContain("maxConcurrency");
    expect(forwarded).toEqual([]);

    const missingBody = await callUpdate({ tenantId: "org-1", id: "queue-1" });
    expect(missingBody.result?.isError).toBe(true);
    expect(missingBody.result?.content?.[0]?.text).toContain("body");
    expect(forwarded).toEqual([]);

    const valid = await callUpdate({ tenantId: "org-1", id: "queue-1", body: { maxConcurrency: 5 } });
    expect(valid.result?.isError).toBe(false);
    expect(forwarded.map((body) => JSON.parse(body))).toEqual([{ maxConcurrency: 5 }]);
  });
});
