import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { controlPlaneCatalog } from "@factorify/application/control-plane/catalog";
import { tempDir } from "@factorify/testing/testing";
import { boot, postJson, readJson, Refused } from "./testing";

const WORKER = "worker-token-for-tests";
const OPERATOR = "operator-token-for-tests";
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const basic = (user: string, password: string) => ({
  Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
});

const Created = Schema.Struct({ account: Schema.Struct({ id: Schema.String }), tokenOnce: Schema.String });

/** A new service account, with the token that is shown this once. */
const account = async (base: string, role: "operator" | "worker") => {
  const made = await readJson(postJson(`${base}/v1/service-accounts`, { name: `ci-${role}`, role }, bearer(OPERATOR)), Created);
  return { id: made.account.id, tokenOnce: made.tokenOnce };
};

describe("the operator token", () => {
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

  it("lets the operator token into every use case for operators, and into none that is for workers alone", async () => {
    const { status } = await secured();
    for (const { id, auth, method, path } of useCases) {
      if (id !== "admin.backupDb") expect((await status(method, path, bearer(OPERATOR))) === 401, id).toBe(auth === "worker-bearer");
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
      ["GET", "/v1/comparisons/cmp_1/files/a/1"],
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

  // @spec INV-DISPATCH-078
  it("does not ask a browser to sign in again when it is another page that is refused, so that it shows the reason", async () => {
    const { base } = await secured();
    const change = (headers: Record<string, string>) =>
      fetch(`${base}/v1/queues/default/pause`, { method: "POST", headers: { Origin: "http://factory.example", ...headers } });
    const refused = await change(basic("me", OPERATOR));
    expect(refused.status).toBe(401);
    expect(refused.headers.get("WWW-Authenticate")).toBeNull();
    expect((await readJson(refused, Refused)).error).toContain("FACTORIFY_ALLOWED_HOSTS");
    expect((await change(basic("me", "wrong"))).headers.get("WWW-Authenticate")).toMatch(/^Basic /);
  });

  it("applies to MCP tools as it does to their routes", async () => {
    const { base } = await secured();
    const callTool = async (headers: Record<string, string>) => {
      const response = await postJson(`${base}/v1/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "queues_list", arguments: {} } }, { Accept: "application/json, text/event-stream", ...headers });
      return response.text();
    };
    expect(await callTool(bearer(WORKER))).toContain('"httpStatus":401');
    expect(await callTool(bearer(OPERATOR))).toContain('"httpStatus":200');
  });

  // @spec INV-DISPATCH-081
  it("tells what the MCP endpoint can do only to operators and workers, as it does the API's documents", async () => {
    const { base, status } = await secured();
    const ask = (method: string, headers: Record<string, string>) =>
      postJson(`${base}/v1/mcp`, { jsonrpc: "2.0", id: 1, method, params: {} }, { Accept: "application/json, text/event-stream", ...headers });
    for (const headers of [{}, bearer("wrong"), basic(OPERATOR, "wrong")]) {
      for (const method of ["initialize", "tools/list", "tools/call"]) {
        const refused = await ask(method, headers);
        expect(refused.status, method).toBe(401);
        expect(await readJson(refused, Refused), method).toMatchObject({ code: "unauthorized" });
      }
      expect(await status("GET", "/v1/mcp", headers)).toBe(401);
    }
    const accounts = [await account(base, "operator"), await account(base, "worker")];
    for (const token of [OPERATOR, WORKER, ...accounts.map(({ tokenOnce }) => tokenOnce)]) {
      expect(await (await ask("tools/list", bearer(token))).text()).toContain('"name":"queues_list"');
    }
  });

  it("lets a service account do its role's work under its own token, until it is revoked", async () => {
    const { base, status } = await secured();
    const create = async (name: string, role: string) => {
      const response = await postJson(`${base}/v1/service-accounts`, { name, role }, { ...bearer(OPERATOR) });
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

  // @spec INV-DISPATCH-080
  it("ends the live event stream of a service account that is revoked, and sends it nothing more", async () => {
    const { base } = await secured();
    const ci = await account(base, "operator");
    const stop = new AbortController();
    try {
      const follow = async (token: string) => {
        const live = await fetch(`${base}/v1/events`, { headers: bearer(token), signal: stop.signal });
        const reader = Option.getOrThrow(Option.fromNullishOr(live.body)).getReader();
        await reader.read(); // the "connected" frame
        return async () => {
          const { done, value } = await reader.read();
          return { done, text: new TextDecoder().decode(value) };
        };
      };
      const [revoked, admitted] = [await follow(ci.tokenOnce), await follow(OPERATOR)];
      await fetch(`${base}/v1/service-accounts/${ci.id}`, { method: "DELETE", headers: bearer(OPERATOR) });
      await postJson(`${base}/v1/queues/default/push`, { factoryId: "example-editorial", items: [{ title: "Not for them", payloadJson: "{}" }] }, bearer(OPERATOR));
      expect(await revoked()).toEqual({ done: true, text: "" });
      expect((await admitted()).text).toContain("data: ");
    } finally {
      stop.abort();
    }
  });

  // @spec INV-DISPATCH-023 INV-DISPATCH-079
  it("knows a service account's token while the database cannot be written, and waits for it once and not at every call", async () => {
    const { srv, base, dir } = await boot({ workerBearerToken: WORKER, operatorToken: OPERATOR });
    const [operator, worker] = [await account(base, "operator"), await account(base, "worker")];
    srv.db.raw.exec("PRAGMA busy_timeout = 1000");
    const finishStep = async (token: string) => {
      const step = { runId: "r1", attempt: 1, name: "film", kind: "step", outcome: { ok: true, value: "paid for" }, durationMs: 1 };
      return (await postJson(`${base}/v1/workers/w1/finish-step`, step, bearer(token))).status;
    };
    const queues = async () => (await fetch(`${base}/v1/queues`, { headers: bearer(operator.tokenOnce) })).status;
    const other = new DatabaseSync(join(dir, "control-plane.db"));
    try {
      other.exec("BEGIN IMMEDIATE");
      // A worker tries again after 500, and gives the step up after 401.
      expect(await finishStep(WORKER)).toBe(500);
      expect(await finishStep(worker.tokenOnce)).toBe(500);
      expect(await queues()).toBe(200);
      const before = performance.now();
      expect(await queues()).toBe(200);
      expect(performance.now() - before).toBeLessThan(900);
    } finally {
      other.close();
    }
  });

  // @spec INV-DISPATCH-079
  it("answers that it broke, not that a token is unknown, when the service accounts cannot be read", async () => {
    const { srv, base } = await boot({ workerBearerToken: WORKER, operatorToken: OPERATOR });
    const { tokenOnce } = await account(base, "worker");
    srv.db.raw.exec("ALTER TABLE service_accounts RENAME TO out_of_reach");
    // For workers, for operators, for both, and one that no use case serves.
    for (const [method, path] of [["POST", "/v1/workers/w1/claim"], ["GET", "/v1/queues"], ["GET", "/v1/runs/missing/hierarchy"], ["GET", "/v1/docs"]] as const) {
      const call = async (token: string) => (await fetch(`${base}${path}`, { method, headers: bearer(token), ...(method === "POST" ? { body: "{}" } : {}) })).status;
      expect(await call(tokenOnce), path).toBe(500);
      expect(await call("a-token-of-nobody"), path).toBe(401);
    }
    expect((await fetch(`${base}/v1/queues`, { headers: bearer(OPERATOR) })).status).toBe(200);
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
