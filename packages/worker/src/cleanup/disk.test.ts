/** What the machine looks at and removes in a clean-up of its disk, in temporary folders only. */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { git, must, tempDir, writeFiles } from "@factorify/testing/testing";
import { onTestFinished } from "vitest";
import { lookAtDisk, removePlaces, setAside } from "./disk";
import type { Candidate, DiskLook, LookRule } from "./inspect-protocol";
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
/** A place as a plan from before named it: when it is removed, it must pass every check again. */
const plannedAs = (rule: string, path: string): Candidate => {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return { rule, path, bytes: 0, newestMs: Number.MAX_SAFE_INTEGER, dev: String(dev), ino: String(ino), onlyBecauseLow: false, runId: null };
};
const reasonsOf = (result: ReturnType<typeof removed>) => result.kept.map(({ reason }) => reason);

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

  // @spec INV-CLEAN-001
  it("keeps every place below a folder that holds KEEP or a marker of its rule, the root too, and never takes a marker for a place", () => {
    const marked = tempDir();
    writeFiles(marked, { KEEP: "", "job-1/out.bin": "x", "job-2/out.bin": "y" });
    const deep = tempDir();
    writeFiles(deep, { "project-a/.pinned": "", "project-a/job-1/out.bin": "x", "project-b/job-2/out.bin": "y" });
    const request = look([ruleOf(marked, { name: "marked" }), ruleOf(deep, { name: "deep", unitDepth: 2, keepMarkers: [".pinned"] })]);

    const result = looked(request);
    expect(result.candidates.map(({ path }) => path)).toEqual([join(deep, "project-b", "job-2")]);
    expect(keptFor(result)).toEqual({ keep_marker: 3 });

    // A plan from before the markers were there names them, and they stay all the same.
    const named = [plannedAs("marked", join(marked, "job-1")), plannedAs("marked", join(marked, "KEEP")), plannedAs("deep", join(deep, "project-a", "job-1"))];
    expect(reasonsOf(removed(request, named))).toEqual(["keep_marker", "keep_marker", "keep_marker"]);
    expect(readdirSync(marked).sort()).toEqual(["KEEP", "job-1", "job-2"]);
    expect(readdirSync(join(deep, "project-a")).sort()).toEqual([".pinned", "job-1"]);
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
  it("refuses a root that holds a folder of Factorify's own also when that folder is named through a link, or is not there yet", () => {
    const base = tempDir();
    mkdirSync(join(base, "real", "temp", "agent-home"), { recursive: true });
    // As the temporary folder of a Mac is reached through /var, a link to /private/var.
    symlinkSync(join(base, "real"), join(base, "linked"));
    for (const own of [join(base, "linked", "temp", "agent-home"), join(base, "linked", "temp", "not-made-yet", "spend")]) {
      for (const root of [join(base, "linked", "temp"), join(base, "real", "temp")]) {
        expect(resolveRoot(root, { ownFolders: [own], isOwn: false }), `${root} with ${own}`).toMatchObject({ refused: { code: "protected" } });
      }
    }
    expect(resolveRoot(join(base, "real", "temp", "agent-home"), { ownFolders: [join(base, "linked", "temp", "agent-home", "inside")], isOwn: false })).toMatchObject({ refused: { code: "protected" } });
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

  // @spec INV-CLEAN-003
  it("keeps a place that holds a repository or a worktree of its own, at any depth, whether its root is in a repository or not", () => {
    // A repository whose only commit is on no remote, in a folder that is in no repository.
    const loose = tempDir();
    writeFiles(loose, { "dormant/work.txt": "the only copy", "plain/out.bin": "x" });
    git(join(loose, "dormant"), "init", "--quiet");
    git(join(loose, "dormant"), "add", ".");
    git(join(loose, "dormant"), "commit", "--quiet", "--message", "never pushed");
    // A worktree with changes in it further down in a place, and one in a folder that its repository ignores.
    const repo = tempDir();
    writeFiles(repo, { ".gitignore": ".worktrees/\n", "a.txt": "a" });
    git(repo, "init", "--quiet");
    git(repo, "add", ".");
    git(repo, "commit", "--quiet", "--message", "first");
    const jobs = tempDir();
    git(repo, "worktree", "add", "--quiet", "-b", "job", join(jobs, "job-1", "checkout"));
    writeFiles(join(jobs, "job-1", "checkout"), { "a.txt": "changed", "new.txt": "not added" });
    git(repo, "worktree", "add", "--quiet", "-b", "feature", join(repo, ".worktrees", "feature"));
    const request = look([ruleOf(loose, { name: "loose" }), ruleOf(jobs, { name: "jobs" }), ruleOf(join(repo, ".worktrees"), { name: "worktrees" })]);

    const result = looked(request);
    expect(result.candidates.map(({ path }) => path)).toEqual([join(loose, "plain")]);
    expect(keptFor(result)).toEqual({ git_repo: 1, git_worktree: 2 });

    const named = [plannedAs("loose", join(loose, "dormant")), plannedAs("jobs", join(jobs, "job-1")), plannedAs("worktrees", join(repo, ".worktrees", "feature"))];
    expect(reasonsOf(removed(request, named))).toEqual(["git_repo", "git_worktree", "git_worktree"]);
    expect(git(join(loose, "dormant"), "log", "--format=%s")).toBe("never pushed");
    expect(readFileSync(join(jobs, "job-1", "checkout", "new.txt"), "utf8")).toBe("not added");
  });

  // @spec INV-CLEAN-003
  it("asks the repository that lies between the root and a place, when the root is in none", () => {
    const root = tempDir();
    const project = join(root, "project");
    writeFiles(project, { ".gitignore": "build/\n", "src/main.ts": "x", "build/out.js": "y", "notes/todo.txt": "z" });
    git(project, "init", "--quiet");
    git(project, "add", ".gitignore", "src");
    git(project, "commit", "--quiet", "--message", "first");
    const request = look([ruleOf(root, { unitDepth: 2 })]);

    const result = looked(request);
    expect(result.candidates.map(({ path }) => path)).toEqual([join(project, "build")]);
    expect(keptFor(result)).toEqual({ tracked: 3, git_repo: 1 });
    expect(reasonsOf(removed(request, [plannedAs("scratch", join(project, "src")), plannedAs("scratch", join(project, "notes"))]))).toEqual(["tracked", "tracked"]);
    expect(readdirSync(project).sort()).toEqual([".git", ".gitignore", "build", "notes", "src"]);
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

  // @spec INV-CLEAN-004
  it("leaves what lies in a deeper root to that root's rule alone, also where the outer rule reaches further down", () => {
    const root = tempDir();
    writeFiles(root, { "long/precious/out.bin": "for 90 days", "long/pinned/.pinned": "", "short/job/out.bin": "x" });
    const outer = ruleOf(root, { name: "outer", unitDepth: 2, unchangedMs: DAY });
    const inner = ruleOf(join(root, "long"), { name: "inner", unchangedMs: 90 * DAY, keepMarkers: [".pinned"] });
    const request = look([outer, inner]);

    const result = looked(request);
    expect(result.candidates.map(({ rule, path }) => `${rule} ${path.slice(root.length + 1)}`)).toEqual(["outer short/job"]);
    expect(keptFor(result)).toEqual({ other_rule: 2, recent: 1, keep_marker: 1 });

    const named = [plannedAs("outer", join(root, "long", "precious")), plannedAs("outer", join(root, "long", "pinned"))];
    expect(reasonsOf(removed(request, named))).toEqual(["other_rule", "other_rule"]);
    expect(readdirSync(join(root, "long")).sort()).toEqual(["pinned", "precious"]);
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
  it("puts back a folder that took the place of the one it looked at, and removes nothing of it", () => {
    const root = tempDir();
    writeFiles(root, { "out/old.bin": "old" });
    const place = must(looked(look([ruleOf(root)])).candidates[0], "a place");
    // A tool makes the folder anew while the clean-up looks at it, as rm -rf out && mv out.new out does.
    writeFiles(root, { "out.new/new.bin": "new" });
    rmSync(join(root, "out"), { recursive: true });
    renameSync(join(root, "out.new"), join(root, "out"));
    const aside = join(root, ".factorify-removing", "b");
    mkdirSync(aside, { recursive: true });

    expect(setAside(place, join(aside, "0"), join(root, "out.factorify-b"))).toEqual({ keptAt: join(root, "out") });
    expect(readFileSync(join(root, "out", "new.bin"), "utf8")).toBe("new");
    expect(readdirSync(aside)).toEqual([]);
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
