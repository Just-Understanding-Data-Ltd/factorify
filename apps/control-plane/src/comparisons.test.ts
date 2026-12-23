import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { must } from "@factorify/testing/testing";
import { ComparisonSchema } from "@factorify/sdk/protocol";
import { Effect, Schema } from "effect";
import { expect, it } from "vitest";
import { postJson, readJson, testServers } from "./test-http";

const servers = testServers();

/** Two films of one title that wait for a person, put side by side. Each file holds the name of its run. */
const compared = async () => {
  const { srv, base, dir } = await servers.boot();
  const runs = ["run_old", "run_new"];
  await Effect.runPromise(
    srv.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: runs.map((runId) => ({ runId, title: "Tides", payloadJson: JSON.stringify({ made: runId }) })) }),
  );
  for (const runId of runs) {
    const folder = join(dir, "artifacts", runId, "attempt-1");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${runId}.mp4`), runId);
    await Effect.runPromise(
      srv.runArtifacts.record({ runId, filename: `${runId}.mp4`, mimeType: "video/mp4", backend: "local-fs", storageKey: runId, uri: `file://${join(folder, `${runId}.mp4`)}`, sha256: runId, bytes: runId.length, retentionClass: "final" }),
    );
  }
  srv.db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
  const { comparisonId } = await readJson(postJson(`${base}/v1/comparisons`, { runId: "run_old", withRunId: "run_new" }), Schema.Struct({ comparisonId: Schema.String }));
  const read = () => readJson(fetch(`${base}/v1/comparisons/${comparisonId}`), ComparisonSchema);
  return { base, dir, comparisonId, read };
};

// @spec INV-DUR-032
it("serves each side's film without saying which run it is", async () => {
  const { base, comparisonId, read } = await compared();
  const { a, b } = await read();
  const films = [must(a.files[0], "a film for A"), must(b.files[0], "a film for B")];
  expect(films.map(({ url }) => url)).toEqual([`/v1/comparisons/${comparisonId}/files/a/1`, `/v1/comparisons/${comparisonId}/files/b/1`]);
  const played: Array<string> = [];
  for (const { url } of films) {
    const served = await fetch(`${base}${url}`);
    expect(served.status).toBe(200);
    expect(JSON.stringify([...served.headers])).not.toMatch(/run_|old|new/);
    played.push(await served.text());
  }
  await postJson(`${base}/v1/comparisons/${comparisonId}/answer`, { better: "a", reviewer: "ann" });
  const { outcome } = await read();
  expect(played).toEqual([outcome?.a.id, outcome?.b.id]);
});

it("serves part of a film, as a player asks for it", async () => {
  const { base, comparisonId } = await compared();
  const file = `${base}/v1/comparisons/${comparisonId}/files/a/1`;
  const part = await fetch(file, { headers: { Range: "bytes=0-2" } });
  expect([part.status, await part.text()]).toEqual([206, "run"]);
  expect((await fetch(file, { method: "HEAD" })).headers.get("content-length")).toBe("7");
});

// @spec INV-DUR-032
it("does not name the run when there is no such film, or it is gone", async () => {
  const { base, dir, comparisonId } = await compared();
  rmSync(join(dir, "artifacts"), { recursive: true });
  mkdirSync(join(dir, "artifacts"));
  for (const path of [`${comparisonId}/files/a/1`, `${comparisonId}/files/b/1`, `${comparisonId}/files/a/2`, `${comparisonId}/files/c/1`, "cmp_none/files/a/1"]) {
    const missing = await fetch(`${base}/v1/comparisons/${path}`);
    expect(missing.status, path).toBe(404);
    expect(await missing.text(), path).not.toMatch(/run_|artifacts/);
  }
});
