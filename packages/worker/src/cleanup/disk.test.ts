/** What the machine looks at and removes in a clean-up of its disk, in temporary folders only. */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { git, tempDir, writeFiles } from "@factorify/testing/testing";
import { onTestFinished } from "vitest";
import { lookAtDisk, removePlaces } from "./disk";
import type { DiskLook, LookRule } from "./inspect-protocol";
import { openFilesNow } from "./open-files";
import { resolveRoot, systemProblem } from "./places";

const DAY = 86_400_000;
const space = { minFreeGb: 0, minFreePct: 10, targetFreeGb: 100, targetFreePct: 20 };
const ruleOf = (root: string, over: Partial<LookRule> = {}): LookRule => ({
  name: "scratch",
  root,
  unitDepth: 1,
  names: ["*"],
  unchangedMs: 7 * DAY,
  unchangedWhenLowMs: null,
  keepMarkers: [],
  runFolders: false,
  isOwn: false,
  ...over,
});
/** As if ten days had passed since the files were written, since a test cannot make a file older. */
const look = (rules: ReadonlyArray<LookRule>, over: Partial<DiskLook> = {}): DiskLook => ({
  command: "disk-look",
  nowMs: Date.now() + 10 * DAY,
  deadlineMs: Date.now() + 60_000,
  workerPid: process.pid,
  ownFolders: [],
  rules,
  space,
  entriesPerPlace: 10_000,
  mostPlaces: 500,
  ...over,
});
const looked = (request: DiskLook) => lookAtDisk(request, openFilesNow(process.pid));
const removed = (request: DiskLook, places: ReturnType<typeof looked>["candidates"]) =>
  removePlaces({ ...request, command: "disk-remove", places, batch: "run_disk_1-1" }, openFilesNow(process.pid));
const keptFor = (result: ReturnType<typeof looked>) => Object.fromEntries(result.kept.map(({ reason, count }) => [reason, count]));

describe("a look at the folders of a rule", () => {
  // @spec INV-CLEAN-001
  it("finds the places that went quiet, and keeps those that changed lately, hold KEEP or a marker, or are open", () => {
    const root = tempDir();
    writeFiles(root, { "old/a.txt": "a", "kept/KEEP": "", "pinned/.pinned": "", "open/log.txt": "x", "quiet/b.txt": "b" });
    const fd = openSync(join(root, "open/log.txt"), "r");
    onTestFinished(() => closeSync(fd));
    const request = look([ruleOf(root, { keepMarkers: [".pinned"] })]);
    const result = looked(request);
    expect(result.refused).toBeUndefined();
    expect(result.candidates.map(({ path }) => path.slice(root.length + 1)).sort()).toEqual(["old", "quiet"]);
    expect(keptFor(result)).toEqual({ keep_marker: 2, open: 1 });
    const recent = looked({ ...request, nowMs: Date.now() });
    expect(recent.candidates).toEqual([]);
    expect(keptFor(recent)).toMatchObject({ recent: 2 });
  });

  // @spec INV-CLEAN-002
  it("refuses a root that is a link, a file or not there, and says why, without looking further", () => {
    const root = tempDir();
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"));
    writeFileSync(join(root, "file"), "");
    const result = looked(look([ruleOf(join(root, "link")), ruleOf(join(root, "file"), { name: "file" }), ruleOf(join(root, "none"), { name: "none" })]));
    expect(result.rules.map(({ refused }) => refused?.code)).toEqual(["link", "not_folder", "missing"]);
    expect(result.candidates).toEqual([]);
    expect(resolveRoot(join(root, "real"), { ownFolders: [root], isOwn: false })).toMatchObject({ refused: { code: "protected" } });
  });

  // @spec INV-CLEAN-002
  it("never cleans the top of the disk, the system, a home folder, keys, or what is directly in a person's own folders", () => {
    const home = "/home/user";
    for (const [folder, part] of [
      ["/tmp", "top of the disk"],
      ["/usr/local/lib", "system"],
      ["/home", "top of the disk"],
      [home, "home folder"],
      [`${home}/.ssh/old`, "keys"],
      [`${home}/Library/Application Support/x`, "Library"],
      [`${home}/Documents/drafts`, "own folders"],
    ] as const) {
      expect(systemProblem(folder, home)).toContain(part);
    }
    for (const fine of [`${home}/Library/Caches/tool`, `${home}/Documents/renders/tmp`, `${home}/src/app/tmp`, "/srv/builds/tmp"]) expect(systemProblem(fine, home)).toBeUndefined();
  });

  // @spec INV-CLEAN-003
  it("keeps what git tracks or does not ignore, and lets go what it ignores", () => {
    const repo = tempDir();
    git(repo, "init", "--quiet");
    writeFiles(repo, { ".gitignore": "out/ignored/\n", "out/ignored/a.bin": "a", "out/mine/notes.txt": "n", "out/tracked/kept.txt": "k" });
    git(repo, "add", ".gitignore", "out/tracked/kept.txt");
    git(repo, "commit", "--quiet", "--message", "first");
    const result = looked(look([ruleOf(join(repo, "out"))]));
    expect(result.candidates.map(({ path }) => path)).toEqual([join(repo, "out/ignored")]);
    expect(keptFor(result)).toEqual({ tracked: 2 });
  });

  // @spec INV-CLEAN-004
  it("keeps a place that holds what is not a file, a folder or a link, and leaves the deeper of two roots to its own rule", () => {
    const root = tempDir();
    writeFiles(root, { "pipe/x": "", "plain/y": "", "inner/z/w": "" });
    expect(spawnSync("mkfifo", [join(root, "pipe/fifo")]).status).toBe(0);
    const result = looked(look([ruleOf(root, { name: "outer" }), ruleOf(join(root, "inner"), { name: "inner" })]));
    expect(result.candidates.map(({ path, rule }) => `${rule} ${path.slice(root.length + 1)}`).sort()).toEqual(["inner inner/z", "outer plain"]);
    expect(keptFor(result)).toEqual({ special_file: 1, other_rule: 1 });
  });

  // @spec INV-CLEAN-010
  it("names no more places than it is asked for, the longest unchanged first, and counts the rest", () => {
    const root = tempDir();
    writeFiles(root, { "a/x": "", "b/x": "", "c/x": "" });
    const past = (Date.now() - 3 * DAY) / 1000;
    utimesSync(join(root, "b/x"), past, past);
    const result = looked(look([ruleOf(root)], { mostPlaces: 2 }));
    expect(result.candidates).toHaveLength(2);
    expect(keptFor(result)).toEqual({ over_limit: 1 });
  });
});

describe("removing the places of a plan", () => {
  // @spec INV-CLEAN-005
  it("removes a place whole, and a link in it without what it leads to", () => {
    const root = tempDir();
    const outside = tempDir();
    writeFiles(outside, { "precious.txt": "keep me" });
    writeFiles(root, { "old/a/b.txt": "b" });
    symlinkSync(join(outside, "precious.txt"), join(root, "old/a/link"));
    symlinkSync(outside, join(root, "old/folder-link"));
    const request = look([ruleOf(root)]);
    const { candidates } = looked(request);
    const result = removed(request, candidates);
    expect(result).toMatchObject({ removed: { count: 1 }, kept: [], failed: [] });
    expect(readdirSync(root)).toEqual([]);
    expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("keep me");
  });

  // @spec INV-CLEAN-006
  it("looks at each place again first, and keeps one that changed, went or became open since it was planned", () => {
    const root = tempDir();
    writeFiles(root, { "changed/a": "", "gone/a": "", "opened/a": "", "marked/a": "", "fine/a": "" });
    const request = look([ruleOf(root)]);
    const { candidates } = looked(request);
    expect(candidates).toHaveLength(5);
    writeFiles(root, { "changed/new": "", "marked/KEEP": "" });
    spawnSync("rm", ["-r", join(root, "gone")]);
    const fd = openSync(join(root, "opened/a"), "r");
    onTestFinished(() => closeSync(fd));
    const result = removed(request, candidates);
    expect(result.removed.count).toBe(1);
    expect(result.kept.map(({ reason, path }) => `${reason} ${path.slice(root.length + 1)}`).sort()).toEqual(["changed changed", "changed marked", "gone gone", "open opened"]);
    expect(existsSync(join(root, "fine"))).toBe(false);
  });

  // @spec INV-CLEAN-006
  it("removes nothing when open files cannot be listed", () => {
    const root = tempDir();
    writeFiles(root, { "a/x": "" });
    const request = look([ruleOf(root)]);
    const { candidates } = looked(request);
    const result = removePlaces({ ...request, command: "disk-remove", places: candidates, batch: "b" }, { problem: "lsof is not installed" });
    expect(result).toMatchObject({ removed: { count: 0 }, refused: { code: "open_files_unknown" } });
    expect(existsSync(join(root, "a"))).toBe(true);
    expect(lookAtDisk(request, { problem: "lsof is not installed" })).toMatchObject({ candidates: [], refused: { code: "open_files_unknown" } });
  });

  // @spec INV-CLEAN-007
  it("finishes what a batch that was cut short moved aside, and leaves nothing of its own behind", () => {
    const root = tempDir();
    writeFiles(root, { ".factorify-removing/run_disk_0-1/0/x": "left", "a/x": "" });
    const request = look([ruleOf(root)]);
    const { candidates } = looked(request);
    expect(candidates.map(({ path }) => path.slice(root.length + 1)).sort()).toEqual([".factorify-removing/run_disk_0-1", "a"]);
    expect(removed(request, candidates).removed.count).toBe(2);
    expect(readdirSync(root)).toEqual([]);
  });
});
