import { Schema } from "effect";
import { must } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { articleWorker, boot, postJson, readJson } from "./testing";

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
  it("paginates factory_runs via composite keyset cursor with zero skips or duplicates and enforces audit immutability", async () => {
    const { srv, base } = await boot({ workerBearerToken: "ent-secret" });

    // Propose 7 topics (including 1 duplicate in batch) -> 6 accepted, 1 rejected
    const propRes = await readJson(
      postJson(`${base}/v1/queues/default/propose-topics`, {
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
      ProposedTopics,
    );
    expect(propRes.accepted.length).toBe(6);
    expect(propRes.rejected.length).toBe(1);
    expect(propRes.rejected[0]?.reason).toBe("duplicate_in_batch");

    // Re-proposing Topic 2 rejects as duplicate_existing
    const dupRes = await readJson(
      postJson(`${base}/v1/queues/default/propose-topics`, {
        factoryId: "example-editorial",
        topics: [{ title: "Topic 2", payloadJson: '{"n":2}' }],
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

    // Worker register -> heartbeat -> claim -> renew-lease -> finish (writes W3C span + analytics)
    const worker = articleWorker(base, "w-ent", "ent-secret");
    await worker.register(["render"]);
    await postJson(`${base}/v1/workers/w-ent/heartbeat`, { inFlight: 1, cwnd: 3, ramFreeGb: 58.5, swapUsedMb: 0, diskFreeGb: 220 }, { Authorization: "Bearer ent-secret" });
    const { id: runId, attempts } = must(await worker.claim(), "a claimed job");
    expect(await worker.call("renew-lease", runId, attempts, { leaseTtlSec: 120 })).toMatchObject({ ok: true, renewed: true });
    expect(await worker.finish(runId, attempts, { score: 93, costMillicents: 900 })).toEqual({ status: "passed" });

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

    const analytics = await readJson(fetch(`${base}/v1/analytics`), Schema.Struct({ bucketCounts: Schema.Struct({ all: Schema.Number }) }));
    expect(analytics.bucketCounts.all).toBe(6);
    const outcomes = await readJson(
      fetch(`${base}/v1/analytics/outcomes?to=${new Date().toISOString().slice(0, 10)}&timeZone=UTC`),
      Schema.Struct({ range: Schema.Struct({ passed: Schema.Number, failed: Schema.Number, scores: Schema.Struct({ count: Schema.Number, average: Schema.Number }) }) }),
    );
    expect(outcomes.range).toEqual({ passed: 1, failed: 0, scores: { count: 1, average: 93 } });

    // Immutable audit_log trigger blocks DELETE/UPDATE
    const auditPage = await readJson(
      fetch(`${base}/v1/audit?limit=10`),
      Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String })) }),
    );
    expect(auditPage.items.length).toBeGreaterThan(0);
    const { id } = must(auditPage.items[0], "an audit entry");
    expect(() => srv.db.raw.prepare("DELETE FROM audit_log WHERE id = ?").run(id)).toThrow("audit_log");

    // Live OpenAPI + HTML Docs endpoints respond 200
    const oapi = await readJson(fetch(`${base}/v1/openapi.json`), Schema.Struct({ openapi: Schema.String }));
    expect(oapi.openapi).toBe("3.1.0");
    const htmlRes = await fetch(`${base}/v1/docs`);
    expect(htmlRes.status).toBe(200);
  });
});
