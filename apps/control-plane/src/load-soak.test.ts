import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { Claimed, Enqueued, must, readJson, testServers } from "./test-http";

describe("Concurrent SQLite WAL Load & Soak Resilience", () => {
  const { boot } = testServers();

  it("handles overlapping concurrent pushes, 4 competing workers claiming with 0 duplicate leases, real multi-page keyset cursor traversal & deduplicated event ingests", async () => {
    const token = "soak-bearer-token";
    const { base } = await boot({ workerBearerToken: token });

    // 1. Register 4 competing workers concurrently (draining every response body)
    const workerIds = ["soak-w1", "soak-w2", "soak-w3", "soak-w4"];
    const regStatuses = await Promise.all(
      workerIds.map((wid) =>
        fetch(`${base}/v1/workers/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            workerId: wid,
            hostSlug: "soak-host",
            name: wid,
            capabilities: ["render:video", "agent:bridge"],
            workflows: ["article@1"],
            // Enough leases between them for all 40 claims (a worker never exceeds its own limit).
            maxConcurrency: 10,
          }),
        }).then(async (r) => {
          await r.text();
          return r.status;
        }),
      ),
    );
    expect(regStatuses.every((s) => s === 200)).toBe(true);

    // The default queue admits 40 running runs, so its max_concurrency does not cap the claims.
    const queueRes = await fetch(`${base}/v1/queues`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "default", maxConcurrency: 40 }),
    });
    expect(queueRes.status).toBeLessThan(300);
    await queueRes.text();

    // Seed an initial 40 runs so competing claims immediately race alongside incoming pushes
    const seedRes = await fetch(`${base}/v1/queues/default/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        factoryId: "example-editorial",
        items: Array.from({ length: 40 }, (_, i) => ({
          title: `Soak Seed ${i}`,
          payloadJson: JSON.stringify({ seed: i }),
        })),
      }),
    });
    expect(seedRes.status).toBe(200);
    await seedRes.text();

    // 2. TRUE OVERLAPPING WAVE: concurrent pushes + competing claims + multi-page keyset cursor reads + event ingests!
    const pushWave = Promise.all(
      Array.from({ length: 10 }, (_, batchIdx) =>
        fetch(`${base}/v1/queues/default/push`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            factoryId: "example-editorial",
            items: Array.from({ length: 4 }, (_, itemIdx) => ({
              title: `Soak Wave B${batchIdx}-I${itemIdx}`,
              payloadJson: JSON.stringify({ batchIdx, itemIdx }),
            })),
          }),
        }).then(async (r) => ({ status: r.status, count: (await readJson(r, Enqueued)).enqueued.length })),
      ),
    );

    const claimWave = Promise.all(
      Array.from({ length: 40 }, (_, i) => {
        const wid = must(workerIds[i % workerIds.length], "a worker id");
        return fetch(`${base}/v1/workers/${wid}/claim`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ capabilities: ["render:video", "agent:bridge"] }),
        }).then(async (r) => ({ status: r.status, jobId: (await readJson(r, Claimed)).job?.id ?? null }));
      }),
    );

    const cursorWalk = (async () => {
      let cursor: string | null = null;
      const seenIds = new Set<string>();
      let pages = 0;
      do {
        const qs = new URLSearchParams({ limit: "15", bucket: "all" });
        if (cursor) qs.set("cursor", cursor);
        const r = await fetch(`${base}/v1/runs?${qs.toString()}`);
        expect(r.status).toBe(200);
        const page = await readJson(
          r,
          Schema.Struct({ runs: Schema.Array(Schema.Struct({ id: Schema.String })), nextCursor: Schema.NullOr(Schema.String) }),
        );
        for (const run of page.runs) seenIds.add(run.id);
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor && pages < 10);
      return { pages, uniqueSeen: seenIds.size };
    })();

    const ingestWave = Promise.all(
      Array.from({ length: 80 }, (_, idx) =>
        fetch(`${base}/v1/events/ingest`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            eventId: `evt_soak_${idx % 40}`,
            schemaVersion: "1.0.0",
            eventType: "ui_page_viewed",
            occurredAt: new Date().toISOString(),
            source: "workbench",
            actor: "soak-tester",
            payload: { idx },
          }),
        }).then(async (r) => {
          await r.text();
          return r.status;
        }),
      ),
    );

    const [pushes, claims, walk, ingests] = await Promise.all([pushWave, claimWave, cursorWalk, ingestWave]);
    expect(pushes.every((p) => p.status === 200)).toBe(true);
    expect(pushes.reduce((a, b) => a + b.count, 0)).toBe(40);
    expect(claims.every((c) => c.status === 200)).toBe(true);
    const claimedIds = claims.map((c) => c.jobId).filter((id) => id !== null);
    expect(claimedIds.length).toBe(40);
    expect(new Set(claimedIds).size).toBe(40);
    expect(walk.pages).toBeGreaterThanOrEqual(3);
    expect(walk.uniqueSeen).toBeGreaterThanOrEqual(40);
    expect(ingests.every((s) => s === 201)).toBe(true);

    // Verify deduplicated event count (40 unique IDs stored out of 80 concurrent requests)
    const evRes = await fetch(`${base}/v1/events/log?eventType=ui_page_viewed&limit=100`);
    const evLog = await readJson(evRes, Schema.Struct({ events: Schema.Array(Schema.JsonObject) }));
    expect(evLog.events.length).toBe(40);

    // Verify zero 5xx errors under overlapping WAL contention
    const rtRes = await fetch(`${base}/v1/metrics/runtime`);
    const rt = await readJson(
      rtRes,
      Schema.Struct({
        runtime: Schema.Struct({ error5xxCount: Schema.Number, p95LatencyMs: Schema.Number, totalRequests: Schema.Number }),
      }),
    );
    expect(rt.runtime.error5xxCount).toBe(0);
    expect(rt.runtime.totalRequests).toBeGreaterThanOrEqual(130);
    expect(rt.runtime.p95LatencyMs).toBeLessThan(5000);
  });
});
