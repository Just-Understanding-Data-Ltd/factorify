import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { controlPlaneCatalog } from "@tx-agent-kit/application/control-plane/catalog";
import { testServers } from "./test-http";

const WORKER = "worker-token-for-tests";
const OPERATOR = "operator-token-for-tests";
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const basic = (user: string, password: string) => ({
  Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
});

const Created = Schema.Struct({ account: Schema.Struct({ id: Schema.String }), tokenOnce: Schema.String });

describe("the operator token", () => {
  const { boot, tempDir } = testServers();

  const secured = async () => {
    const webDistDir = join(tempDir(), "web");
    mkdirSync(webDistDir);
    writeFileSync(join(webDistDir, "index.html"), "<title>Factorify</title>");
    const { base } = await boot({ workerBearerToken: WORKER, operatorToken: OPERATOR, webDistDir });
    const call = (method: string, path: string, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, { method, headers, signal: AbortSignal.timeout(5_000), ...(method === "GET" ? {} : { body: "{}" }) });
    const status = async (method: string, path: string, headers?: Record<string, string>) => {
      const response = await call(method, path, headers);
      await response.body?.cancel();
      return response.status;
    };
    return { base, call, status };
  };

  // One test per caller: each sends a request to every use case.
  const useCases = controlPlaneCatalog.map(({ id, auth, alsoFor, http }) => ({
    id,
    auth,
    method: http.method,
    path: http.path.replaceAll(/:[A-Za-z]+/g, "missing"),
    open: auth === "signed-webhook" || alsoFor === "anyone",
    workers: auth === "worker-bearer" || alsoFor === "workers",
  }));

  it("refuses every use case without a token, unless its contract is open", async () => {
    const { status } = await secured();
    for (const { id, method, path, open } of useCases) {
      expect((await status(method, path)) === 401, id).toBe(id === "webhooks.ingest" ? false : !open);
    }
  });

  it("lets the worker token into the use cases workers need, and no others", async () => {
    const { status } = await secured();
    for (const { id, method, path, open, workers } of useCases) {
      expect((await status(method, path, bearer(WORKER))) === 401, id).toBe(!open && !workers);
    }
  });

  it("lets the operator token into every use case for operators", async () => {
    const { status } = await secured();
    for (const { id, auth, method, path } of useCases) {
      if (auth === "tailscale-operator" && id !== "admin.backupDb") {
        expect(await status(method, path, bearer(OPERATOR)), id).not.toBe(401);
      }
    }
  });

  it("guards the workbench, docs, live events, media and uploads, and lets a browser sign in with it", async () => {
    const { call, status } = await secured();
    for (const [method, path] of [
      ["GET", "/"],
      ["GET", "/workflows"],
      ["GET", "/v1/docs"],
      ["GET", "/v1/openapi.json"],
      ["GET", "/v1/events"],
      ["GET", "/v1/artifacts/run_1/a.png"],
      ["POST", "/v1/runs/run_1/attachments?filename=a.png"],
    ] as const) {
      const refused = await call(method, path);
      expect(refused.status, path).toBe(401);
      expect(refused.headers.get("WWW-Authenticate"), path).toMatch(/^Basic /);
      expect(await status(method, path, bearer(WORKER)), path).toBe(401);
      expect(await status(method, path, basic("anyone", OPERATOR)), path).not.toBe(401);
    }
    expect(await status("GET", "/", basic(OPERATOR, "wrong"))).toBe(401);
    expect(await status("GET", "/", { Authorization: "Basic !!!" })).toBe(401);
    expect(await status("GET", "/health")).toBe(200);
  });

  it("applies to MCP tools as it does to their routes", async () => {
    const { base } = await secured();
    const callTool = async (headers: Record<string, string>) => {
      const response = await fetch(`${base}/v1/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "queues_list", arguments: {} } }),
      });
      return response.text();
    };
    expect(await callTool({})).toContain('"httpStatus":401');
    expect(await callTool(bearer(WORKER))).toContain('"httpStatus":401');
    expect(await callTool(bearer(OPERATOR))).toContain('"httpStatus":200');
  });

  it("lets a service account do its role's work under its own token, until it is revoked", async () => {
    const { base, status } = await secured();
    const create = async (name: string, role: string) => {
      const response = await fetch(`${base}/v1/service-accounts`, {
        method: "POST",
        headers: { ...bearer(OPERATOR), "Content-Type": "application/json" },
        body: JSON.stringify({ name, role }),
      });
      return { status: response.status, body: Schema.decodeOption(Schema.fromJsonString(Created))(await response.text()) };
    };
    const made = async (name: string, role: string) => Option.getOrThrow((await create(name, role)).body);
    const ci = await made("ci", "operator");
    const gpu = await made("gpu-1", "worker");
    expect((await create("ci", "worker")).status).toBe(409);
    expect((await create("<script>", "worker")).status).toBe(400);

    expect(await status("GET", "/v1/queues", bearer(ci.tokenOnce))).toBe(200);
    expect(await status("GET", "/", basic("ci", ci.tokenOnce))).toBe(200);
    expect(await status("POST", "/v1/workers/w1/claim", bearer(ci.tokenOnce))).toBe(401);
    expect(await status("POST", "/v1/workers/w1/claim", bearer(gpu.tokenOnce))).not.toBe(401);
    expect(await status("GET", "/v1/queues", bearer(gpu.tokenOnce))).toBe(401);
    expect(await status("GET", "/v1/service-accounts", bearer(gpu.tokenOnce))).toBe(401);

    const listed = await (await fetch(`${base}/v1/service-accounts`, { headers: bearer(OPERATOR) })).text();
    expect(listed).toContain('"name":"gpu-1"');
    expect(listed).toMatch(/"last_used_at":"2/);
    expect(listed).not.toMatch(/fcp_|sha256/);
    const audit = await (await fetch(`${base}/v1/audit`, { headers: bearer(OPERATOR) })).text();
    expect(audit).toContain("service_account.created");
    expect(audit).not.toContain("fcp_");

    expect(await status("DELETE", `/v1/service-accounts/${ci.account.id}`, bearer(OPERATOR))).toBe(200);
    expect(await status("GET", "/v1/queues", bearer(ci.tokenOnce))).toBe(401);
    expect((await create("ci", "operator")).status).toBe(201);
    expect(await status("DELETE", "/v1/service-accounts/missing", bearer(OPERATOR))).toBe(404);
  });

  it("is required once another machine can reach the control plane, and must be a separate, long token", async () => {
    await expect(boot({ host: "0.0.0.0", workerBearerToken: WORKER })).rejects.toThrow(/FACTORIFY_OPERATOR_TOKEN/);
    await expect(boot({ allowedHosts: ["cp.example.com"], workerBearerToken: WORKER })).rejects.toThrow(/FACTORIFY_OPERATOR_TOKEN/);
    await expect(boot({ workerBearerToken: WORKER, operatorToken: WORKER })).rejects.toThrow(/must differ/);
    await expect(boot({ workerBearerToken: WORKER, operatorToken: "short" })).rejects.toThrow(/at least 16/);
    await expect(boot({ operatorToken: OPERATOR })).rejects.toThrow(/FACTORIFY_WORKER_TOKEN/);
    await expect(boot()).resolves.toBeDefined();
  });
});
