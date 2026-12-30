/** What a worker is told of its working folders, on a real database and disk, with an R2 on localhost. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { defaultFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import { recordArtifact, sha256Hex } from "@domains/factory-runs";
import { insertRuns } from "@domains/factory-runs/testing";
import { fakeR2Config, openFakeR2, tempDir } from "@factorify/testing/testing";
import { vi } from "vitest";
import { fixedConfigStore, openUseCaseTestDeps } from "../platform/testing";
import { adviseOnRunFolders } from "./run-folders";

const NOW = new Date("2026-03-01T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

const setup = (storage: Partial<FactorifyConfig["storage"]> = {}, options: { readonly r2?: false; readonly tidyFolders?: FactorifyConfig["tidyFolders"] } = {}) => Effect.gen(function* () {
  const config = { ...defaultFactorifyConfig, storage: { ...defaultFactorifyConfig.storage, runFolderMinutesAfterEnd: 60, ...storage }, tidyFolders: options.tidyFolders ?? [] };
  const r2 = yield* Effect.promise(() => openFakeR2());
  vi.stubGlobal("fetch", r2.fetch);
  const { db, deps: all } = yield* openUseCaseTestDeps(fixedConfigStore(config));
  const artifactsRoot = join(tempDir(), "artifacts");
  const deps = { ...all, artifactsRoot, ...(options.r2 === false ? {} : { r2Config: fakeR2Config }) };

  const addRun = (id: string, status: string, updatedAt: string, heldBy?: string) => insertRuns(db.orm, { id, status, updated_at: updatedAt, leased_by_worker: heldBy });
  const record = (runId: string, filename: string, text: string, uri: string) =>
    recordArtifact(
      db.orm,
      { runId, filename, mimeType: "video/mp4", backend: uri.startsWith("r2://") ? "cloudflare-r2" : "local-fs", storageKey: uri.startsWith("r2://") ? `runs/${runId}/attempt-1/${filename}` : filename, uri, sha256: sha256Hex(text), bytes: text.length, retentionClass: "final" },
      minutesAgo(600),
    );
  /** A file that the run published straight to R2, as a worker with its own way in does. */
  const inR2 = (runId: string, filename = "film.mp4", text = `${runId}/${filename}`) => {
    const key = `runs/${runId}/attempt-1/${filename}`;
    r2.store(key, Buffer.from(text));
    record(runId, filename, text, `r2://${fakeR2Config.bucket}/${key}`);
    return key;
  };
  /** A file that the run published into the artifacts folder. */
  const onDisk = (runId: string, filename = "film.mp4", text = `${runId}/${filename}`) => {
    const path = join(artifactsRoot, runId, "attempt-1", filename);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    record(runId, filename, text, `file://${path}`);
    return path;
  };
  const alerts = () => db.raw.prepare(`SELECT kind, detail FROM alerts ORDER BY rowid`).all().map((row) => [String(row["kind"]), String(row["detail"])]);
  const advise = (runIds: ReadonlyArray<string>, freeGb = 500, workerId = "w1") => adviseOnRunFolders(deps, { workerId, runIds, freeGb }, NOW);
  /** A worker takes the run up again. */
  const claim = (id: string) => void db.raw.prepare(`UPDATE factory_runs SET status = 'running', leased_by_worker = 'w2' WHERE id = ?`).run(id);
  return { r2, addRun, inR2, onDisk, alerts, advise, claim };
});

describe("what a worker is told of its working folders", () => {
  // @spec INV-WF-191
  it.effect("names the other folders that config.toml has it tidy, as they are written there, whatever runs it has", () => Effect.gen(function* () {
    const tidyFolders = [
      { path: "~/data/downloads", olderThanHours: 24, how: "remove" as const, as: "downloads", prefix: "", depth: 1 },
      { path: "/srv/renders/out", olderThanHours: 720, how: "archive" as const, as: "renders/2026", prefix: ".partial-", depth: 2 },
    ];
    const t = yield* setup({}, { tidyFolders });
    expect(yield* t.advise([])).toEqual({ remove: [], toMakeRoom: [], idleDays: 7, lowFreeGb: 0, minFreeGb: 0, tidy: tidyFolders });
  }));

  // @spec INV-WF-172
  it.effect("lets the folder of a run go that has been over long enough, with its files in R2 or in the artifacts folder", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("in_r2", "passed", minutesAgo(61));
    t.inR2("in_r2");
    t.addRun("on_disk", "failed", minutesAgo(600));
    t.onDisk("on_disk");
    t.addRun("published_nothing", "cancelled", minutesAgo(600));
    t.addRun("just_over", "passed", minutesAgo(5));
    t.inR2("just_over");
    t.addRun("running", "running", minutesAgo(600), "w1");
    t.addRun("waiting", "waiting-human-review", minutesAgo(600));
    t.inR2("waiting");

    const advice = yield* t.advise(["in_r2", "on_disk", "published_nothing", "just_over", "running", "waiting", "folder_of_another_control_plane"]);
    expect(advice).toEqual({ remove: ["on_disk", "published_nothing", "in_r2"], toMakeRoom: [], idleDays: 7, lowFreeGb: 0, minFreeGb: 0, tidy: [] });
    // Only asked whether they are there: nothing is fetched to say so.
    expect(t.r2.requests).toEqual(["HEAD runs/in_r2/attempt-1/film.mp4"]);
    expect(t.alerts()).toEqual([]);
  }));

  // @spec INV-WF-184
  it.effect("keeps the folder of a run that a worker took up again while its files were looked for", () => Effect.gen(function* () {
    const t = yield* setup({ runFolderMinutesWhileWaiting: 60 });
    t.addRun("approved_meanwhile", "waiting-human-review", minutesAgo(600));
    const film = t.inR2("approved_meanwhile");
    t.addRun("still_waiting", "waiting-human-review", minutesAgo(600));
    t.inR2("still_waiting");
    t.r2.behaviour.refuse = (method, key) => {
      if (method === "HEAD" && key === film) t.claim("approved_meanwhile");
      return undefined;
    };
    expect((yield* t.advise(["approved_meanwhile", "still_waiting"])).remove).toEqual(["still_waiting"]);
  }));

  // @spec INV-WF-173
  it.effect("keeps the folder of a run whose published file is not where it was kept, and says so", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("lost_in_r2", "passed", minutesAgo(600));
    t.r2.objects.delete(t.inR2("lost_in_r2"));
    t.inR2("lost_in_r2", "sheet.jpg");
    t.addRun("shorter_in_r2", "passed", minutesAgo(600));
    t.r2.store(t.inR2("shorter_in_r2"), Buffer.from("cut"));
    t.addRun("whole", "passed", minutesAgo(600));
    t.inR2("whole");

    const advice = yield* t.advise(["lost_in_r2", "shorter_in_r2", "whole"]);
    expect(advice.remove).toEqual(["whole"]);
    expect(t.alerts()).toEqual([["published_file_missing", expect.stringContaining("Run lost_in_r2 published film.mp4,")]]);
    // Told once a day, however often the worker asks.
    yield* t.advise(["lost_in_r2", "shorter_in_r2", "whole"]);
    expect(t.alerts()).toHaveLength(1);
  }));

  it.effect("keeps every folder whose files it cannot ask R2 about", () => Effect.gen(function* () {
    const t = yield* setup();
    t.addRun("old", "passed", minutesAgo(600));
    t.inR2("old");
    t.r2.behaviour.refuse = () => 503;
    expect((yield* t.advise(["old"])).remove).toEqual([]);
    expect(t.alerts()).toEqual([]);

    const without = yield* setup({}, { r2: false });
    without.addRun("old", "passed", minutesAgo(600));
    without.inR2("old");
    expect((yield* without.advise(["old"])).remove).toEqual([]);
  }));

  // @spec INV-WF-174
  it.effect("lets the folder of a run that waits for a person go only where the settings say so", () => Effect.gen(function* () {
    const kept = yield* setup({ workerLowFreeGb: 100 });
    kept.addRun("waiting", "waiting-human-review", minutesAgo(600));
    kept.inR2("waiting");
    expect(yield* kept.advise(["waiting"], 5)).toMatchObject({ remove: [], toMakeRoom: [] });

    const t = yield* setup({ runFolderMinutesWhileWaiting: 30 });
    t.addRun("waiting", "waiting-human-review", minutesAgo(31));
    t.inR2("waiting");
    t.addRun("waiting_since_now", "waiting-human-review", minutesAgo(2));
    t.inR2("waiting_since_now");
    // Somebody approved it, and a worker has taken it up again.
    t.addRun("approved", "running", minutesAgo(600), "w2");
    expect((yield* t.advise(["waiting", "waiting_since_now", "approved"])).remove).toEqual(["waiting"]);
  }));

  // @spec INV-WF-175
  it.effect("makes room with the folders that rested longest once the disk has less free than the lower limit, and tells people", () => Effect.gen(function* () {
    const t = yield* setup({ runFolderMinutesWhileWaiting: 600, workerLowFreeGb: 100, workerMinFreeGb: 40 });
    t.addRun("over_now", "passed", minutesAgo(1));
    t.inR2("over_now");
    t.addRun("waits_a_while", "waiting-human-review", minutesAgo(20));
    t.inR2("waits_a_while");
    t.addRun("over_and_lost", "passed", minutesAgo(30));
    t.r2.objects.delete(t.inR2("over_and_lost"));
    const folders = ["over_now", "waits_a_while", "over_and_lost"];

    expect(yield* t.advise(folders, 100)).toEqual({ remove: [], toMakeRoom: [], idleDays: 7, lowFreeGb: 100, minFreeGb: 40, tidy: [] });
    expect(t.alerts()).toEqual([]);

    expect(yield* t.advise(folders, 99.96)).toMatchObject({ remove: [], toMakeRoom: ["waits_a_while", "over_now"] });
    expect(t.alerts().map(([kind]) => kind)).toEqual(["worker_disk_low", "published_file_missing"]);
    expect(t.alerts()[0]?.[1]).toContain("worker w1 has 100 GB free, and [storage] worker_low_free_gb is 100");

    yield* t.advise(folders, 39);
    yield* t.advise(folders, 38);
    expect(t.alerts().map(([kind]) => kind)).toEqual(["worker_disk_low", "published_file_missing", "worker_disk_full"]);
    expect(t.alerts()[2]?.[1]).toContain("[storage] worker_min_free_gb is 40");
    // Another worker has a disk of its own.
    yield* t.advise(folders, 38, "w2");
    expect(t.alerts()).toHaveLength(4);
  }));
});
