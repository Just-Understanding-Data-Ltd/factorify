/** Tidying the folders that config.toml names, on a real disk and with an R2 on localhost. */
import { chmodSync, existsSync, lutimesSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import type { TidyFolder } from "@factorify/config";
import { fakeR2Config, openFakeR2, tempDir } from "@factorify/testing/testing";
import { Deferred, Effect } from "effect";
import { vi } from "vitest";
import { oneAtATime, tidyFolders, type Tidying } from "./tidy-folders";

const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const HOUR_MS = 3600 * 1000;

/** A home folder with nothing in it but `data`, where the folders to tidy are. */
const aMachine = () => {
  const home = join(tempDir(), "home");
  const data = join(home, "data");
  mkdirSync(data, { recursive: true });
  /** Everything from the folder of a path down to `data` was last written to so many hours ago. */
  const lastWritten = (path: string, hoursAgo: number) => {
    const at = new Date(NOW - hoursAgo * HOUR_MS);
    for (let each = path; each !== data; each = dirname(each)) lutimesSync(each, at, at);
  };
  /** Writes these files under `data`, each with the folders on its way, all last written to so many hours ago. */
  const put = (hoursAgo: number, ...files: ReadonlyArray<string>) => {
    for (const file of files) {
      mkdirSync(dirname(join(data, file)), { recursive: true });
      writeFileSync(join(data, file), file);
    }
    for (const file of files) lastWritten(join(data, file), hoursAgo);
  };
  const tidy = (rules: ReadonlyArray<TidyFolder>, more: Partial<Tidying> = {}) => tidyFolders({ rules, r2: undefined, home, apart: [], now: NOW, ...more });
  const left = (folder = "downloads") => readdirSync(join(data, folder)).sort();
  return { home, data, put, lastWritten, tidy, left };
};

const rule = (over: Partial<TidyFolder> = {}): TidyFolder => ({ path: "~/data/downloads", olderThanHours: 24, how: "remove", as: "downloads", prefix: "", depth: 1, ...over });

const namesOf = (things: ReadonlyArray<{ readonly path: string }>) => things.map(({ path }) => path.split("/").at(-1));

describe("what goes out of a folder that config.toml names", () => {
  it.effect("is each thing directly in it that nothing has written to for as long as the rule says", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(25, "downloads/old-clip/a.mp4", "downloads/old.zip");
    m.put(23, "downloads/new-clip/a.mp4", "downloads/new.zip");
    const { removed, retained, warnings } = yield* m.tidy([rule()]);
    expect(m.left()).toEqual(["new-clip", "new.zip"]);
    expect(removed).toEqual([
      { path: join(m.data, "downloads/old-clip"), bytes: 24, reason: "nothing wrote to it for 1 day" },
      { path: join(m.data, "downloads/old.zip"), bytes: 17, reason: "nothing wrote to it for 1 day" },
    ]);
    expect(retained.map(({ reason }) => reason)).toEqual(["written to within 1 day", "written to within 1 day"]);
    expect(warnings).toEqual([]);
  }));

  // @spec INV-WF-188
  it.effect("stays whole while anything in it was written to lately, however deep", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(500, "downloads/job/done/a.mp4", "downloads/job/render/frames/1.png");
    m.put(1, "downloads/job/render/frames/2.png");
    // Only the one file is new: the folders above it say nothing of it.
    for (const folder of ["downloads/job/render/frames", "downloads/job/render", "downloads/job"]) utimesSync(join(m.data, folder), new Date(NOW - 500 * HOUR_MS), new Date(NOW - 500 * HOUR_MS));
    const { removed, retained } = yield* m.tidy([rule()]);
    expect(removed).toEqual([]);
    expect(retained).toEqual([{ path: join(m.data, "downloads/job"), bytes: 90, reason: "written to within 1 day" }]);
    expect(existsSync(join(m.data, "downloads/job/done/a.mp4"))).toBe(true);
  }));

  // @spec INV-WF-188
  it.effect("is never a hidden thing, unless the prefix of the rule begins with a dot and names it", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(500, "downloads/.partial-1/a.mp4", "downloads/.cache/a", "downloads/.env", "downloads/partial-2/a.mp4");
    const plain = yield* m.tidy([rule()]);
    expect(m.left()).toEqual([".cache", ".env", ".partial-1"]);
    expect(namesOf(plain.removed)).toEqual(["partial-2"]);
    expect(plain.retained.map(({ reason }) => reason)).toEqual(Array.from({ length: 3 }, () => "hidden: only a rule whose prefix begins with a dot is about such things"));

    m.put(500, "downloads/partial-2/a.mp4");
    const named = yield* m.tidy([rule({ prefix: ".partial-" })]);
    expect(m.left()).toEqual([".cache", ".env", "partial-2"]);
    expect(namesOf(named.removed)).toEqual([".partial-1"]);
    // What the prefix does not name is none of the rule's business.
    expect(named.retained).toEqual([]);
  }));

  // @spec INV-WF-188
  it.effect.each([
    { mark: "KEEP", reason: "marked with a KEEP file" },
    { mark: ".keep", reason: "marked with a KEEP file" },
    { mark: ".git/HEAD", reason: "a checkout of a repository, whose work may not be pushed" },
    { mark: ".active", reason: "work is under way in it" },
    { mark: ".running", reason: "work is under way in it" },
  ])("is never a folder with $mark directly in it, however old", ({ mark, reason }) => Effect.gen(function* () {
    const m = aMachine();
    m.put(5000, "downloads/job/a.mp4", `downloads/job/${mark}`, "downloads/other/a.mp4", `downloads/other/deeper/${mark}`);
    const { removed, retained } = yield* m.tidy([rule()]);
    // A mark further in says nothing of the folder as a whole.
    expect(namesOf(removed)).toEqual(["other"]);
    expect(retained.map(({ path, reason: why }) => [path, why])).toEqual([[join(m.data, "downloads/job"), reason]]);
    expect(existsSync(join(m.data, "downloads/job/a.mp4"))).toBe(true);
  }));

  // @spec INV-WF-188
  it.effect("is nothing of a folder that bears such a mark itself", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(5000, "downloads/.git/HEAD", "downloads/src/a.ts", "downloads/notes.txt");
    m.put(5000, "cache/heard/KEEP", "cache/heard/old/a.json", "cache/measures/old/a.json");
    const { removed, retained } = yield* m.tidy([rule(), rule({ path: "~/data/cache", depth: 2 })]);
    expect(m.left()).toEqual([".git", "notes.txt", "src"]);
    expect(namesOf(removed)).toEqual(["old"]);
    expect(m.left("cache/heard")).toEqual(["KEEP", "old"]);
    expect(retained.map(({ path, reason }) => [path, reason])).toEqual([
      [join(m.data, "downloads"), "a checkout of a repository, whose work may not be pushed, so nothing in it is looked at"],
      [join(m.data, "cache/heard"), "marked with a KEEP file, so nothing in it is looked at"],
    ]);
  }));

  // @spec INV-WF-188
  it.effect("lies as deep as the rule says, and the folders on the way stay", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(500, "cache/clips/.partial-1/a.mp4", "cache/clips/whole/a.mp4", "cache/heard/.partial-2", "cache/.partial-top/a", "cache/.hidden/.partial-3/a", "cache/loose.txt");
    m.put(1, "cache/takes/.partial-new/a.wav");
    mkdirSync(join(m.data, "elsewhere/.partial-4"), { recursive: true });
    symlinkSync(join(m.data, "elsewhere"), join(m.data, "cache/linked"));
    m.lastWritten(join(m.data, "elsewhere/.partial-4"), 500);
    const { removed, retained } = yield* m.tidy([rule({ path: "~/data/cache", prefix: ".partial-", depth: 2 })]);
    expect(removed.map(({ path }) => path)).toEqual([join(m.data, "cache/clips/.partial-1"), join(m.data, "cache/heard/.partial-2")]);
    expect(retained.map(({ path }) => path)).toEqual([join(m.data, "cache/takes/.partial-new")]);
    expect(m.left("cache")).toEqual([".hidden", ".partial-top", "clips", "heard", "linked", "loose.txt", "takes"]);
    expect(m.left("cache/clips")).toEqual(["whole"]);
    // A hidden folder on the way is not looked into, and neither is one that a link leads to.
    expect(existsSync(join(m.data, "cache/.hidden/.partial-3"))).toBe(true);
    expect(existsSync(join(m.data, "elsewhere/.partial-4"))).toBe(true);
  }));

  // @spec INV-WF-188
  it.effect("is never what cannot be read, which is said", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(500, "downloads/locked/inner/a.mp4", "downloads/undated/a.mp4", "downloads/plain/a.mp4");
    for (const each of ["downloads/undated/a.mp4", "downloads/undated"]) utimesSync(join(m.data, each), new Date(0), new Date(0));
    const inner = join(m.data, "downloads/locked/inner");
    chmodSync(inner, 0o000);
    const { removed, retained, warnings } = yield* m.tidy([rule()]).pipe(Effect.ensuring(Effect.sync(() => chmodSync(inner, 0o755))));
    // Whoever may read everything, as root does, finds nothing locked.
    const isLocked = process.getuid?.() !== 0;
    expect(namesOf(removed)).toEqual(isLocked ? ["plain"] : ["locked", "plain"]);
    expect(retained.map(({ path, reason }) => [path.split("/").at(-1), reason])).toEqual([...(isLocked ? [["locked", "cannot be read, so it stays"]] : []), ["undated", "cannot be read, so it stays"]]);
    expect(warnings).toHaveLength(isLocked ? 2 : 1);
    expect(warnings.at(-1)).toBe(`"${join(m.data, "downloads/undated")}" cannot be read, so it stays: it does not say when it was last written to`);
  }));

  it.effect("is a link by itself, and never what the link leads to", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(1, "kept/film.mp4");
    mkdirSync(join(m.data, "downloads"));
    symlinkSync(join(m.data, "kept"), join(m.data, "downloads/latest"));
    m.lastWritten(join(m.data, "downloads/latest"), 500);
    expect(namesOf((yield* m.tidy([rule()])).removed)).toEqual(["latest"]);
    expect(existsSync(join(m.data, "kept/film.mp4"))).toBe(true);
  }));
});

describe("where a worker tidies", () => {
  // @spec INV-WF-187
  it.effect.each([{ path: "~/" }, { path: "~/data/../.." }, { path: "data/downloads" }, { path: "/" }])("is nowhere for the path $path, whoever passed the rule on", ({ path }) => Effect.gen(function* () {
    const m = aMachine();
    m.put(500, "downloads/old/a.mp4");
    const { removed, warnings } = yield* m.tidy([rule({ path })]);
    expect(removed).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining(`[[tidy_folders]] ${JSON.stringify(path)} is not tidied: path cannot be`)]);
    expect(m.left()).toEqual(["old"]);
  }));

  // @spec INV-WF-187
  it.effect("is never the home folder, nor a folder that holds it, also when the path is written from the root", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(500, "downloads/old/a.mp4");
    for (const path of [m.home, dirname(m.home), `${m.home}/`]) {
      const { removed, warnings } = yield* m.tidy([rule({ path, depth: 3 })]);
      expect(removed).toEqual([]);
      expect(warnings).toEqual([expect.stringContaining("is the home folder or holds it")]);
    }
    expect(m.left()).toEqual(["old"]);
  }));

  // @spec INV-WF-187
  it.effect("is never where a link leads that the rule could not have named itself", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(500, "downloads/old/a.mp4", "runs/run_1/a.mp4");
    symlinkSync(m.home, join(m.data, "to-home"));
    symlinkSync(join(m.data, "runs"), join(m.data, "to-runs"));
    const led = yield* m.tidy([rule({ path: "~/data/to-home", depth: 2 }), rule({ path: "~/data/to-runs" })], { apart: [join(m.data, "runs")] });
    expect(led.removed).toEqual([]);
    expect(led.warnings).toEqual([expect.stringContaining("is the home folder or holds it"), expect.stringContaining("looked after by rules of its own")]);
    expect(existsSync(join(m.data, "runs/run_1/a.mp4"))).toBe(true);
    // A link to a folder that the rule may name is followed.
    symlinkSync(join(m.data, "downloads"), join(m.data, "to-downloads"));
    expect(namesOf((yield* m.tidy([rule({ path: "~/data/to-downloads" })])).removed)).toEqual(["old"]);
  }));

  // @spec INV-WF-187
  it.effect("is never in what Factorify keeps by rules of its own, nor around it", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(500, "state/runs/run_1/a.mp4", "state/notes/a.txt");
    const apart = [join(m.data, "state/runs")];
    const { removed, warnings } = yield* m.tidy([rule({ path: "~/data/state/runs" }), rule({ path: "~/data/state" }), rule({ path: "~/data", depth: 3 })], { apart });
    expect(removed).toEqual([]);
    expect(warnings).toHaveLength(3);
    expect(m.left("state")).toEqual(["notes", "runs"]);
  }));

  it.effect("says nothing of a folder that is not on this machine", () => Effect.gen(function* () {
    const m = aMachine();
    expect(yield* m.tidy([rule({ path: "~/data/not-here" }), rule({ path: "/srv/not/here/at-all" })])).toEqual({ removed: [], retained: [], archived: [], warnings: [] });
  }));

  it.effect("carries out the rules beside one that is refused", () => Effect.gen(function* () {
    const m = aMachine();
    m.put(500, "downloads/old/a.mp4");
    const { removed, warnings } = yield* m.tidy([rule({ path: "~/" }), rule({ olderThanHours: 0 }), rule()]);
    expect(namesOf(removed)).toEqual(["old"]);
    expect(warnings).toHaveLength(2);
  }));
});

/** A machine with a bucket, and renders of which two are old folders. */
const withRenders = Effect.gen(function* () {
  const r2 = yield* Effect.promise(() => openFakeR2());
  vi.stubGlobal("fetch", r2.fetch);
  const m = aMachine();
  m.put(800, "renders/october/film.mp4", "renders/october/frames/1.png", "renders/september/film.mp4", "renders/loose.mp4");
  m.put(2, "renders/november/film.mp4");
  const archive = rule({ path: "~/data/renders", olderThanHours: 720, how: "archive", as: "renders/2026" });
  return { r2, m, archive, tidy: (more: Partial<Tidying> = {}) => m.tidy([archive], { r2: fakeR2Config, ...more }) };
});

describe("what is kept in the bucket before it goes", () => {
  // @spec INV-WF-189
  it.effect("is each old folder, under the name of the rule and its own, and only once every file came back the same", () => Effect.gen(function* () {
    const { r2, m, tidy } = yield* withRenders;
    const { removed, retained, archived, warnings } = yield* tidy();
    expect(warnings).toEqual([]);
    expect(m.left("renders")).toEqual(["loose.mp4", "november"]);
    expect(namesOf(removed)).toEqual(["october", "september"]);
    expect(removed[0]?.reason).toBe("kept in the bucket and removed here: nothing wrote to it for 30 days");
    expect(archived).toEqual([
      { path: join(m.data, "renders/october"), uri: "r2://media/folders/renders/2026/october/", manifest: "r2://media/folders/renders/2026/october.manifest.json", files: 2, bytes: 52 },
      { path: join(m.data, "renders/september"), uri: "r2://media/folders/renders/2026/september/", manifest: "r2://media/folders/renders/2026/september.manifest.json", files: 1, bytes: 26 },
    ]);
    expect(r2.objects.get("folders/renders/2026/october/frames/1.png")?.toString()).toBe("renders/october/frames/1.png");
    // Each file was read back whole before its folder went.
    expect(r2.requests.filter((request) => request.startsWith("GET ")).sort()).toEqual(["GET folders/renders/2026/october/film.mp4", "GET folders/renders/2026/october/frames/1.png", "GET folders/renders/2026/september/film.mp4"]);
    expect(retained.map(({ path, reason }) => [path.split("/").at(-1), reason])).toEqual([
      ["loose.mp4", "a file by itself: only folders are kept in the bucket"],
      ["november", "written to within 30 days"],
    ]);
  }));

  // @spec INV-WF-189
  it.effect("stays on the machine when the bucket gives other bytes back, and the next folder is tried all the same", () => Effect.gen(function* () {
    const { r2, m, tidy } = yield* withRenders;
    r2.behaviour.corrupt = (bytes) => (bytes.toString().includes("october/film") ? Buffer.from("other bytes") : bytes);
    const { removed, retained, archived, warnings } = yield* tidy();
    expect(namesOf(removed)).toEqual(["september"]);
    expect(archived).toHaveLength(1);
    expect(m.left("renders")).toEqual(["loose.mp4", "november", "october"]);
    expect(existsSync(join(m.data, "renders/october/frames/1.png"))).toBe(true);
    expect(retained.find(({ path }) => path === join(m.data, "renders/october"))?.reason).toBe("could not be kept in the bucket, so it stays");
    expect(warnings).toEqual([expect.stringContaining("Nothing was removed")]);
  }));

  // @spec INV-WF-189
  it.effect("stays on a machine that has no bucket, which is said once for the folder", () => Effect.gen(function* () {
    const { r2, m, tidy } = yield* withRenders;
    const { removed, retained, archived, warnings } = yield* tidy({ r2: undefined });
    expect([removed, archived]).toEqual([[], []]);
    expect(m.left("renders")).toEqual(["loose.mp4", "november", "october", "september"]);
    expect(retained.filter(({ reason }) => reason === "no bucket on this machine to keep it in").map(({ path }) => path.split("/").at(-1))).toEqual(["october", "september"]);
    expect(warnings).toEqual([expect.stringContaining("This machine has no bucket")]);
    expect(r2.requests).toEqual([]);
  }));

  // @spec INV-WF-189
  it.effect("stays when its name is none that the bucket takes, and goes under the folder it lies in when the rule looks deeper", () => Effect.gen(function* () {
    const { r2, m } = yield* withRenders;
    m.put(800, "renders/october/take 1/a.mp4", "renders/october/take-2/a.mp4");
    const { removed, retained } = yield* m.tidy([rule({ path: "~/data/renders", olderThanHours: 720, how: "archive", as: "renders", depth: 2 })], { r2: fakeR2Config });
    expect(removed.map(({ path }) => path)).toEqual([join(m.data, "renders/october/frames"), join(m.data, "renders/october/take-2")]);
    expect([...r2.objects.keys()].sort()).toEqual([
      "folders/renders/october/frames.manifest.json",
      "folders/renders/october/frames/1.png",
      "folders/renders/october/take-2.manifest.json",
      "folders/renders/october/take-2/a.mp4",
    ]);
    expect(retained.find(({ path }) => path === join(m.data, "renders/october/take 1"))?.reason).toContain('cannot be kept in the bucket as "renders/october/take 1"');
  }));

  // @spec INV-WF-192
  it.effect("is only named by a dry run, which removes nothing and sends nothing", () => Effect.gen(function* () {
    const { r2, m, archive } = yield* withRenders;
    m.put(500, "downloads/old/a.mp4");
    const { removed, archived, warnings } = yield* m.tidy([archive, rule()], { r2: fakeR2Config, dryRun: true });
    expect(removed.map(({ path, reason }) => [path.split("/").at(-1), reason])).toEqual([
      ["october", "kept in the bucket and removed here: nothing wrote to it for 30 days"],
      ["september", "kept in the bucket and removed here: nothing wrote to it for 30 days"],
      ["old", "nothing wrote to it for 1 day"],
    ]);
    expect([archived, warnings]).toEqual([[], []]);
    expect(r2.requests).toEqual([]);
    expect([m.left("renders"), m.left()]).toEqual([["loose.mp4", "november", "october", "september"], ["old"]]);
  }));
});

describe("a pass that is started again and again", () => {
  // @spec INV-WF-190
  it.effect("is not begun a second time while it is under way, and is begun again once it is over", () => Effect.gen(function* () {
    const started: Array<Effect.Effect<void>> = [];
    const start = oneAtATime((work) => void started.push(work));
    const gate = yield* Deferred.make<void>();
    let passes = 0;
    const pass = Effect.andThen(Effect.sync(() => { passes += 1; }), Deferred.await(gate));
    expect([start(pass), start(pass), start(pass)]).toEqual([true, false, false]);
    expect(started).toHaveLength(1);
    yield* Deferred.succeed(gate, undefined);
    yield* Effect.forEach(started, (work) => work);
    expect([start(pass), passes]).toEqual([true, 1]);
  }));

  it.effect("is begun again after one that died", () => Effect.gen(function* () {
    const started: Array<Effect.Effect<void>> = [];
    const start = oneAtATime((work) => void started.push(work));
    start(Effect.die("the disk went away"));
    yield* Effect.exit(Effect.forEach(started, (work) => work));
    expect(start(Effect.void)).toBe(true);
  }));
});
