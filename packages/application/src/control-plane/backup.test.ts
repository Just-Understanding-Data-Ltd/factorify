import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeR2Config, must, openFakeR2, run, tempDir } from "@factorify/testing/testing";
import { afterEach, expect, it, vi } from "vitest";
import { makeBackupRunner } from "./backup";
import { openSqliteDb } from "./db/sqlite";
import { openUseCaseTestDeps } from "./use-cases/testing";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const setup = async () => {
  const r2 = await openFakeR2();
  vi.stubGlobal("fetch", r2.fetch);
  const { db, deps } = await run(openUseCaseTestDeps());
  await run(deps.execRepo.ensureQueue("kept-in-the-copy", 3));
  return { r2, db, backup: makeBackupRunner({ ...deps, r2Config: fakeR2Config }) };
};

it("puts a copy of the database in R2 that opens, with more time the larger it is", async () => {
  const { r2, db, backup } = await setup();
  db.raw.exec("CREATE TABLE filler AS SELECT zeroblob(4000000) AS bytes");
  const timeouts = vi.spyOn(AbortSignal, "timeout");
  const { r2Key, localPath } = await run(backup("test"));
  expect(r2Key).toMatch(/^backups\/sqlite\/factorify-[\dTZ-]+\.db$/);
  expect(localPath).toBeNull();
  expect(Math.max(...timeouts.mock.calls.map(([ms]) => ms))).toBeGreaterThan(60_000 + 4_000_000 / 500);

  const copy = join(tempDir(), "copy.db");
  writeFileSync(copy, must(r2.objects.get(r2Key ?? ""), "the stored copy"));
  const restored = await run(openSqliteDb(copy));
  expect(restored.raw.prepare("SELECT id FROM queues WHERE id = 'kept-in-the-copy'").get()).toBeDefined();
  await run(restored.close());
  await run(db.close());
});

it("counts only the old copies that it could delete", async () => {
  const { r2, db, backup } = await setup();
  const listed = Array.from({ length: 31 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`).flatMap((day) =>
    ["08", "09"].map((hour) => `<Contents><Key>backups/sqlite/factorify-${day}T${hour}.db</Key><LastModified>${day}T${hour}:00:00Z</LastModified></Contents>`),
  );
  // The fake R2 keeps a listing, which has no key, under the bucket's own path.
  r2.objects.set(`/${fakeR2Config.bucket}`, Buffer.from(`<ListBucketResult>${listed.join("")}</ListBucketResult>`));
  const deletes = () => r2.requests.filter((request) => request.startsWith("DELETE ")).length;
  // R2 answers 404 for one that is gone already, which is as good as deleted.
  r2.behaviour.refuse = (method) => (method === "DELETE" ? (deletes() === 1 ? 503 : 404) : undefined);
  const { prunedCount } = await run(backup("test"));
  expect(deletes()).toBeGreaterThan(1);
  expect(prunedCount).toBe(deletes() - 1);
  await run(db.close());
});
