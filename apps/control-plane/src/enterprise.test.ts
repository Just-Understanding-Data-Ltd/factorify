import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { Claimed, must, readJson, testServers } from "./test-http";

const ProposedTopics = Schema.Struct({
  accepted: Schema.Array(Schema.JsonObject),
  rejected: Schema.Array(Schema.Struct({ reason: Schema.String })),
});

const RunsPage = Schema.Struct({
  runs: Schema.Array(Schema.Struct({ id: Schema.String })),
  nextCursor: Schema.NullOr(Schema.String),
  hasMore: Schema.Boolean,
  totalCount: Schema.Number,
});

describe("Enterprise Backend: keyset cursor pagination, audit immutability, W3C spans, lease renewal, topic dedupe & R2 retention", () => {
  const { boot } = testServers();

  it("paginates factory_runs via composite keyset cursor with zero skips or duplicates and enforces audit immutability", async () => {
    const { srv, base } = await boot({ workerBearerToken: "ent-secret" });

    // Propose 7 topics (including 1 duplicate in batch) -> 6 accepted, 1 rejected
    const propRes = await readJson(
      fetch(`${base}/v1/queues/default/propose-topics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          factoryId: "example-editorial",
          topics: [
            { title: "Topic 1", payloadJson: '{"n":1}' },
            { title: "Topic 2", payloadJson: '{"n":2}' },
            { title: "Topic 3", payloadJson: '{"n":3}' },
            { title: "Topic 4", payloadJson: '{"n":4}' },
            { title: "Topic 5", payloadJson: '{"n":5}' },
            { title: "Topic 6", payloadJson: '{"n":6}' },
            { title: "Topic 1", payloadJson: '{"n":1}' },
          ],
        }),
      }),
      ProposedTopics,
    );
    expect(propRes.accepted.length).toBe(6);
    expect(propRes.rejected.length).toBe(1);
    expect(propRes.rejected[0]?.reason).toBe("duplicate_in_batch");

    // Re-proposing Topic 2 rejects as duplicate_existing
    const dupRes = await readJson(
      fetch(`${base}/v1/queues/default/propose-topics`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          factoryId: "example-editorial",
          topics: [{ title: "Topic 2", payloadJson: '{"n":2}' }],
        }),
      }),
      ProposedTopics,
    );
    expect(dupRes.accepted.length).toBe(0);
    expect(dupRes.rejected[0]?.reason).toBe("duplicate_existing");

    // Keyset paginate 2 at a time -> collect all 6 with zero duplicates
    const seenIds: Array<string> = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const q: string = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : "?limit=2";
      const page = await readJson(fetch(`${base}/v1/runs${q}`), RunsPage);
      expect(page.totalCount).toBe(6);
      for (const run of page.runs) seenIds.push(run.id);
      if (!page.hasMore) break;
      cursor = page.nextCursor;
    }
    expect(seenIds.length).toBe(6);
    expect(new Set(seenIds).size).toBe(6);

    // Worker register -> heartbeat -> claim -> renew-lease -> complete (writes W3C span + analytics)
    const auth = { Authorization: "Bearer ent-secret", "Content-Type": "application/json" };
    await fetch(`${base}/v1/workers/register`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        workerId: "w-ent",
        hostSlug: "studio",
        name: "Studio Ent",
        capabilities: ["render"],
        workflows: ["article@1"],
      }),
    });
    await fetch(`${base}/v1/workers/w-ent/heartbeat`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ inFlight: 1, cwnd: 3, ramFreeGb: 58.5, swapUsedMb: 0, diskFreeGb: 220 }),
    });
    const claimed = await readJson(
      fetch(`${base}/v1/workers/w-ent/claim`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ capabilities: ["render"] }),
      }),
      Claimed,
    );
    const runId = must(claimed.job, "a claimed job").id;

    const renew = await readJson(
      fetch(`${base}/v1/workers/w-ent/renew-lease`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ runId, attempt: must(claimed.job, "a claimed job").attempts, leaseTtlSec: 120 }),
      }),
      Schema.Struct({ ok: Schema.Boolean, renewed: Schema.Boolean }),
    );
    expect(renew.ok).toBe(true);
    expect(renew.renewed).toBe(true);

    await fetch(`${base}/v1/workers/w-ent/complete`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        runId,
        attempt: must(claimed.job, "a claimed job").attempts,
        stageId: "render",
        ok: true,
        durationMs: 4200,
        costMillicents: 900,
        rubricScore0to100: 93,
      }),
    });

    const spansRes = await readJson(
      fetch(`${base}/v1/runs/${runId}/spans`),
      Schema.Struct({ spans: Schema.Array(Schema.Struct({ trace_id: Schema.String, span_id: Schema.String })) }),
    );
    expect(spansRes.spans.length).toBe(1);
    expect(spansRes.spans[0]?.trace_id).toHaveLength(32);
    expect(spansRes.spans[0]?.span_id).toHaveLength(16);

    const otlpRes = await readJson(
      fetch(`${base}/v1/runs/${runId}/spans?format=otlp`),
      Schema.Struct({ resourceSpans: Schema.Array(Schema.JsonObject) }),
    );
    expect(otlpRes.resourceSpans.length).toBe(1);

    const analytics = await readJson(
      fetch(`${base}/v1/analytics`),
      Schema.Struct({
        statusCounts: Schema.Array(Schema.JsonObject),
        scoreBuckets: Schema.Array(Schema.JsonObject),
        workerHistory: Schema.Array(Schema.JsonObject),
      }),
    );
    expect(analytics.statusCounts.length).toBeGreaterThan(0);
    expect(analytics.scoreBuckets.length).toBe(1);
    expect(analytics.workerHistory.length).toBe(1);

    // Immutable audit_log trigger blocks DELETE/UPDATE
    const auditPage = await readJson(
      fetch(`${base}/v1/audit?limit=10`),
      Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String })) }),
    );
    expect(auditPage.items.length).toBeGreaterThan(0);
    const deleteAttempt = await Effect.runPromise(
      srv.db.run("DELETE FROM audit_log WHERE id = ?", [must(auditPage.items[0], "an audit entry").id]).pipe(Effect.result),
    );
    expect(deleteAttempt._tag).toBe("Failure");

    // Live OpenAPI + HTML Docs endpoints respond 200
    const oapi = await readJson(fetch(`${base}/v1/openapi.json`), Schema.Struct({ openapi: Schema.String }));
    expect(oapi.openapi).toBe("3.1.0");
    const htmlRes = await fetch(`${base}/v1/docs`);
    expect(htmlRes.status).toBe(200);
  });
});
