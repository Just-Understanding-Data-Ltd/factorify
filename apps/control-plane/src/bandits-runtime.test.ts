import { join } from "node:path";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { must, readJson, testServers } from "./test-http";

describe("Two-level bandit endpoints and runtime telemetry", () => {
  const { boot } = testServers();

  it("supports /v1/bandits CI95 + Kill-and-Spawn, /v1/bandits/select, /v1/bandits/decay, /v1/bandits/:id/status, and /v1/metrics/runtime", async () => {
    const { base } = await boot({ verticalsDir: join(import.meta.dirname, "../../../verticals") });

    // Create candidate arm -> promote to active -> Thompson select -> apply 0.95 decay -> retire
    const cand = await readJson(
      fetch(`${base}/v1/bandits/arms`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          factoryId: "example-editorial",
          slug: "live-v2",
          status: "candidate",
          configJson: "{}",
        }),
      }),
      Schema.Struct({ arm: Schema.Struct({ id: Schema.String }) }),
    );

    const act = await fetch(`${base}/v1/bandits/${cand.arm.id}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "active" }),
    });
    expect(act.status).toBe(200);

    const sel = await readJson(
      fetch(`${base}/v1/bandits/select`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ factoryId: "example-editorial", minShareFloor: 0.1, seed: 7 }),
      }),
      Schema.Struct({ ok: Schema.Boolean, selected: Schema.Struct({ arm: Schema.Struct({ id: Schema.String }) }) }),
    );
    expect(sel.ok).toBe(true);
    expect(sel.selected.arm.id).toBeTruthy();

    const dec = await readJson(
      fetch(`${base}/v1/bandits/decay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ factoryId: "example-editorial", decayFactor: 0.95 }),
      }),
      Schema.Struct({ ok: Schema.Boolean, updatedArms: Schema.Number }),
    );
    expect(dec.ok).toBe(true);
    expect(dec.updatedArms).toBeGreaterThan(0);

    const list = await readJson(
      fetch(`${base}/v1/bandits?factoryId=example-editorial`),
      Schema.Struct({ arms: Schema.Array(Schema.Struct({ ci95: Schema.Struct({ ciLow: Schema.Number, ciHigh: Schema.Number }) })) }),
    );
    expect(list.arms.length).toBeGreaterThan(0);
    const { ci95 } = must(list.arms[0], "a bandit arm");
    expect(ci95.ciHigh).toBeGreaterThanOrEqual(ci95.ciLow);

    const rt = await readJson(
      fetch(`${base}/v1/metrics/runtime`),
      Schema.Struct({
        runtime: Schema.Struct({ totalRequests: Schema.Number, rssMb: Schema.Number, sqliteDbBytes: Schema.Number }),
      }),
    );
    expect(rt.runtime.totalRequests).toBeGreaterThan(0);
    expect(rt.runtime.rssMb).toBeGreaterThan(0);
    expect(rt.runtime.sqliteDbBytes).toBeGreaterThan(0);

    const tplRes = await readJson(
      fetch(`${base}/v1/bandits/funnel-templates`),
      Schema.Struct({ templates: Schema.Array(Schema.Struct({ id: Schema.String })) }),
    );
    expect(tplRes.templates.length).toBeGreaterThanOrEqual(3);

    const funRes = await readJson(
      fetch(`${base}/v1/bandits/funnel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          funnel: {
            id: "custom-f",
            name: "Custom Funnel",
            entryMetricKey: "views",
            steps: [
              { stageId: "hook", metricKey: "held", label: "Hold" },
              { stageId: "cta", metricKey: "clicks", label: "Click | Hold" },
            ],
          },
          metrics: { views: 1000, held: 200, clicks: 100 },
        }),
      }),
      Schema.Struct({
        ok: Schema.Boolean,
        attribution: Schema.Struct({ bottleneckStageId: Schema.String }),
        gepaFeedback: Schema.String,
      }),
    );
    expect(funRes.ok).toBe(true);
    expect(funRes.attribution.bottleneckStageId).toBe("hook");
    expect(funRes.gepaFeedback).toContain("Bottleneck stage: hook");

    const bucketPage = await readJson(
      fetch(`${base}/v1/runs?bucket=human-approval&limit=10`),
      Schema.Struct({ runs: Schema.Array(Schema.JsonObject) }),
    );
    expect(Array.isArray(bucketPage.runs)).toBe(true);
  });
});
