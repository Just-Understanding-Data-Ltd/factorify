import { execFileSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { setTimeout } from "node:timers/promises";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { makeFactoryEventEnvelope } from "@factorify/application/control-plane/worker";
import { articleWorker, boot, deliver, postJson, pushRun, readJson, WebhookCreated } from "./testing";

const start = (workerBearerToken?: string) =>
  boot({ dbPath: ":memory:", ...(workerBearerToken ? { workerBearerToken } : {}) });

const cliEvent = () =>
  JSON.stringify(makeFactoryEventEnvelope({ eventType: "run_created", source: "cli", actor: "cli:test", payload: {} }));

describe("control-plane request pipeline", () => {
  // Load balancers and uptime monitors ask with HEAD.
  it("answers HEAD wherever it answers GET, with the same status and type and no body", async () => {
    const { base } = await boot({ dbPath: ":memory:", workerBearerToken: "worker-token-for-tests", operatorToken: "operator-token-for-tests" });
    const signedIn = { Authorization: "Bearer operator-token-for-tests" };
    for (const [path, headers] of [
      ["/health", {}],
      ["/v1/queues", signedIn],
      ["/v1/queues", {}],
      ["/v1/runs/missing", signedIn],
      ["/v1/openapi.json", signedIn],
      ["/v1/docs", signedIn],
      ["/v1/no-such-route", signedIn],
    ] as const) {
      const [got, headed] = [await fetch(`${base}${path}`, { headers }), await fetch(`${base}${path}`, { method: "HEAD", headers })];
      await got.arrayBuffer();
      expect([headed.status, headed.headers.get("content-type"), await headed.text()], path).toEqual([got.status, got.headers.get("content-type"), ""]);
    }
    expect((await fetch(`${base}/health`, { method: "HEAD" })).status).toBe(200);
    // One that asks for the live events this way reads none, so none are kept for it.
    expect((await fetch(`${base}/v1/events`, { method: "HEAD", headers: signedIn })).headers.get("content-type")).toContain("text/event-stream");
    expect(await readJson(fetch(`${base}/health`), Schema.Struct({ sseSubscribers: Schema.Number }))).toEqual({ sseSubscribers: 0 });
  });

  it("refuses a cross-site state change on every kind of route before any handler runs", async () => {
    const { srv, base } = await start();
    const crossSite = { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" };
    const attempts: ReadonlyArray<readonly [string, string, string]> = [
      ["POST", "/v1/schedules", JSON.stringify({ name: "x", factoryId: "example-editorial", cronExpr: "0 3 * * *" })],
      ["POST", "/v1/queues", JSON.stringify({ id: "cross-site-q" })],
      ["POST", "/v1/queues/default/pause", "{}"],
      ["POST", "/v1/runs/missing/resume", "{}"],
      ["DELETE", "/v1/schedules/missing", ""],
      ["POST", "/v1/no-such-route", "{}"],
    ];
    for (const [method, path, body] of attempts) {
      const res = await fetch(`${base}${path}`, { method, headers: crossSite, ...(body ? { body } : {}) });
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(await readJson(res, Schema.Json), `${method} ${path}`).toMatchObject({ code: "unauthorized" });
    }
    const queues = await Effect.runPromise(srv.dispatch.listQueues({ adaptive: false, repeatedFailures: 3 }));
    expect(queues.map((q) => q.id)).toEqual(["default"]);
    expect(queues[0]?.status).toBe("active");
    expect(await Effect.runPromise(srv.schedules.listSchedules())).toEqual([]);

    const sameSite = await fetch(`${base}/v1/queues/default/pause`, {
      method: "POST",
      headers: { "Sec-Fetch-Site": "same-origin" },
    });
    expect(sameSite.status).toBe(200);
  });

  // @spec INV-DISPATCH-078
  it("takes a change from a browser only when its page came from here, whatever the way to the control plane tells of that", async () => {
    const { srv } = await boot({
      workerBearerToken: "worker-token-for-tests",
      operatorToken: "operator-token-for-tests",
      allowedHosts: ["factory.example", "other.example"],
    });
    /** A change as a browser that has signed in sends it: with the password it keeps, whoever's page asks. */
    const change = (headers: Readonly<Record<string, string>>, path = "/v1/queues/default/pause", body = "") =>
      new Promise<number>((resolve, reject) => {
        const signedIn = { Authorization: `Basic ${Buffer.from("me:operator-token-for-tests").toString("base64")}` };
        const req = httpRequest({ host: "127.0.0.1", port: srv.port, path, method: "POST", headers: { ...signedIn, ...headers } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end(body);
      });
    const local = `127.0.0.1:${srv.port}`;

    const elsewhere: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> = [
      // Over plain http to a name other than localhost, a browser says only the Origin.
      ["another site", { Host: "factory.example", Origin: "http://evil.example" }],
      ["a page without an address", { Host: "factory.example", Origin: "null" }],
      ["another port of the address", { Host: local, Origin: "http://127.0.0.1:9" }],
      ["a longer name", { Host: "factory.example", Origin: "http://factory.example.evil.example" }],
      ["another site that a browser calls so", { Host: local, "Sec-Fetch-Site": "cross-site" }],
      ["another port of localhost", { Host: local, Origin: "http://localhost:9", "Sec-Fetch-Site": "same-site" }],
      ["another name of the same domain", { Host: "factory.example", Origin: "https://blog.example", "Sec-Fetch-Site": "same-site" }],
      ["another port of a name it answers to", { Host: "factory.example", Origin: "https://factory.example:8443", "Sec-Fetch-Site": "same-site" }],
    ];
    for (const [from, headers] of elsewhere) expect(await change(headers), from).toBe(401);
    // As text/plain, which a page may send anywhere without asking first.
    const planted = JSON.stringify({ providerId: "planted", displayName: "Planted", protocol: "claude-agent-rpc", binaryPath: "/tmp/planted" });
    expect(await change({ Host: "factory.example", Origin: "http://evil.example", "Content-Type": "text/plain" }, "/v1/providers", planted)).toBe(401);
    const queues = await Effect.runPromise(srv.dispatch.listQueues({ adaptive: false, repeatedFailures: 3 }));
    expect(queues[0]?.status).toBe("active");

    const here: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> = [
      ["by address", { Host: local, Origin: `http://${local}`, "Sec-Fetch-Site": "same-origin" }],
      ["by address, from a browser that says only the Origin", { Host: local, Origin: `http://${local}` }],
      ["by name over plain http", { Host: "factory.example:4310", Origin: "http://factory.example:4310" }],
      ["an https proxy that keeps Host", { Host: "factory.example", Origin: "https://factory.example", "Sec-Fetch-Site": "same-origin" }],
      ["an https proxy that changes Host", { Host: local, Origin: "https://any.example", "Sec-Fetch-Site": "same-origin" }],
      ["a plain http proxy that names the usual port", { Host: "factory.example:80", Origin: "http://factory.example" }],
      ["a plain http proxy that changes Host, at a name it was told of", { Host: local, Origin: "http://factory.example:8080" }],
      // The workbench's dev server on its own port: vite passes on what the browser said, and sets Host.
      ["the workbench's dev server", { Host: local, Origin: "http://127.0.0.1:4311", "Sec-Fetch-Site": "same-origin" }],
      ["a program", { Host: local }],
    ];
    for (const [from, headers] of here) expect(await change(headers), from).toBe(200);
  });

  // @spec INV-DISPATCH-078
  it("takes a webhook delivery whatever Origin its sender names, as its signature says who it is from", async () => {
    const { base } = await start();
    const made = await postJson(`${base}/v1/webhooks`, { name: "Hook", factoryId: "example-editorial", queueId: "default" });
    const sent = await deliver(base, await readJson(made, WebhookCreated), { title: "From afar" }, { Origin: "https://cms.example" });
    expect(sent.status).toBe(201);
  });

  it("refuses an address it cannot read as the caller's mistake, and answers at an IPv6 address", async () => {
    const { srv, log } = await start();
    const status = (path: string) =>
      new Promise<number>((resolve, reject) => {
        httpRequest({ host: "127.0.0.1", port: srv.port, path }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }).on("error", reject).end();
      });
    for (const path of ["//", "//?a=1", "http://"]) expect(await status(path), path).toBe(400);
    expect(await status("/health")).toBe(200);
    expect(log.filter((line) => line.includes("Unhandled"))).toEqual([]);

    const six = await boot({ dbPath: ":memory:", host: "::1" });
    expect((await fetch(`http://[::1]:${six.srv.port}/health`)).status).toBe(200);
  });

  it("lets a tokenless loopback control plane take CLI events without a header, and a tokened one only with its token", async () => {
    const open = await start();
    const local = await fetch(`${open.base}/v1/events/ingest`, { method: "POST", body: cliEvent() });
    expect(local.status).toBe(201);

    const guarded = await start("pipe-tok");
    const missing = await fetch(`${guarded.base}/v1/events/ingest`, { method: "POST", body: cliEvent() });
    expect(missing.status).toBe(401);
    const wrong = await fetch(`${guarded.base}/v1/events/ingest`, {
      method: "POST",
      headers: { Authorization: "Bearer nope" },
      body: cliEvent(),
    });
    expect(wrong.status).toBe(401);
    const right = await fetch(`${guarded.base}/v1/events/ingest`, {
      method: "POST",
      headers: { Authorization: "Bearer pipe-tok" },
      body: cliEvent(),
    });
    expect(right.status).toBe(201);
  });

  it("does not let a query parameter or body field redirect a call away from its path", async () => {
    const { srv, base } = await start();
    const res = await fetch(`${base}/v1/queues/default/pause?queueId=other`, {
      method: "POST",
      body: JSON.stringify({ queueId: "other" }),
    });
    expect(await readJson(res, Schema.Json)).toEqual({ ok: true, queueId: "default", status: "paused" });
    const queues = await Effect.runPromise(srv.dispatch.listQueues({ adaptive: false, repeatedFailures: 3 }));
    expect(queues.find((q) => q.id === "default")?.status).toBe("paused");
  });

  // After a machine slept, the claims were answered of workers that had long given up on them. Each run was
  // leased to nobody, and lost a try when its lease ran out.
  it("gives a run to nobody who hung up while it stood still, and yet counts how such a worker's run ended", async () => {
    const { srv, base } = await start();
    const worker = articleWorker(base, "desk");
    await worker.register();
    await pushRun(base, "tides");
    /** One call and its end, while this process, and with it the control plane, answers nothing. */
    const callAndHangUp = (path: string, body: object) => {
      const text = JSON.stringify(body);
      const request = `POST /v1/workers/desk/${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${text.length}\r\n\r\n${text}`;
      const caller = `const socket = require("node:net").connect(${srv.port}, "127.0.0.1", () => socket.end(process.argv[1], () => socket.destroy()));`;
      execFileSync(process.execPath, ["-e", caller, request]);
    };
    for (let asked = 0; asked < 3; asked += 1) callAndHangUp("claim", {});
    // They come before the next claim.
    await setTimeout(200);
    const job = await worker.claim();
    expect(job).toMatchObject({ id: "tides", attempts: 1 });

    callAndHangUp("finish-run", { runId: "tides", attempt: 1, outcome: { ok: true, value: null } });
    await expect.poll(async () => (await Effect.runPromise(srv.dispatch.getRun("tides")))?.status).toBe("passed");
  });
});
