import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { makeFactoryEventEnvelope } from "@tx-agent-kit/application/control-plane/worker";
import { readJson, testServers } from "./test-http";

const { boot } = testServers();
const start = (workerBearerToken?: string) =>
  boot({ dbPath: ":memory:", ...(workerBearerToken ? { workerBearerToken } : {}) });

const cliEvent = () =>
  JSON.stringify(makeFactoryEventEnvelope({ eventType: "run_created", source: "cli", actor: "cli:test", payload: {} }));

describe("control-plane request pipeline", () => {
  // The check used to live in one route file's preamble, so it held only for routes served after it.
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
    const queues = await Effect.runPromise(srv.execRepo.listQueues());
    expect(queues.map((q) => q.id)).toEqual(["default"]);
    expect(queues[0]?.status).toBe("active");
    expect(await Effect.runPromise(srv.schedules.listSchedules())).toEqual([]);

    const sameSite = await fetch(`${base}/v1/queues/default/pause`, {
      method: "POST",
      headers: { "Sec-Fetch-Site": "same-origin" },
    });
    expect(sameSite.status).toBe(200);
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
    const queues = await Effect.runPromise(srv.execRepo.listQueues());
    expect(queues.find((q) => q.id === "default")?.status).toBe("paused");
  });
});
