import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { readJson, testServers } from "./test-http";

const WORKFLOW_VERTICAL = `export const plugin = {
  id: "wire", name: "Wire", version: "1",
  rubrics: [{ id: "rb-wire", name: "R", version: "1", passThreshold: 80, criteriaJson: "[]" }],
  factories: [{
    id: "wire-article", name: "Article", version: "1", outputType: "text/markdown",
    workflow: { name: "article", version: 1, run: () => "code stays here" },
    defaultRubricId: "rb-wire", approvalMode: "needs_human_approve",
  }],
  arms: [],
};
`;

describe("typed workflow operations over HTTP", () => {
  const { boot, tempDir } = testServers();

  it("takes a run from claim to finish with the six worker calls, and lists its entries", async () => {
    const verticalsDir = tempDir();
    mkdirSync(join(verticalsDir, "wire"));
    writeFileSync(join(verticalsDir, "wire", "index.mjs"), WORKFLOW_VERTICAL);
    const { base } = await boot({ verticalsDir });
    const post = (path: string, body: object) =>
      fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const call = (path: string, body: object) =>
      readJson(post(`/v1/workers/w1/${path}`, { runId: "r1", attempt: 1, ...body }), Schema.Json);

    await post("/v1/workers/register", { workerId: "w1", hostSlug: "h", name: "w1", capabilities: [], workflows: ["article@1"] });
    const pushed = await post("/v1/queues/default/push", {
      factoryId: "wire-article",
      items: [{ runId: "r1", title: "Tides", payloadJson: '{"topic":"tides"}' }],
    });
    expect(pushed.ok).toBe(true);
    expect(await call("claim", {})).toMatchObject({ job: { id: "r1", attempts: 1 } });

    expect(await call("open-run", {})).toMatchObject({ workflow: { name: "article", version: 1 }, input: { topic: "tides" }, finished: [] });
    expect(await call("start-step", { name: "write", kind: "step" })).toMatchObject({ next: "run" });
    expect(
      await call("finish-step", { name: "write", kind: "step", outcome: { ok: true, value: "text" }, durationMs: 3 }),
    ).toMatchObject({ next: "continue", outcome: { ok: true, value: "text" } });
    expect(await call("ask-wait", { wait: { kind: "timer", name: "cool", durationMs: 0 } })).toMatchObject({ state: "ready" });
    expect(await call("leave-run", { because: { reason: "elsewhere", step: "render", needs: [] } })).toMatchObject({ status: "queued" });
    await call("claim", {});
    expect(await call("finish-run", { attempt: 2, outcome: { ok: true, value: "# Tides" } })).toMatchObject({ status: "passed" });

    const { entries } = await readJson(
      fetch(`${base}/v1/runs/r1/entries`),
      Schema.Struct({ entries: Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String })) }),
    );
    expect(entries).toEqual([
      { name: "write", status: "completed" },
      { name: "cool", status: "completed" },
    ]);
    expect((await fetch(`${base}/v1/runs/nope/entries`)).status).toBe(404);
    // A name that could not be a journal key never reaches the journal.
    expect((await post("/v1/workers/w1/start-step", { runId: "r1", attempt: 2, name: "../x", kind: "step" })).status).toBe(400);
    expect((await post("/v1/workers/w1/start-step", { runId: "r1", attempt: 2, name: "x", kind: "step" })).status).toBe(409);
  });
});
