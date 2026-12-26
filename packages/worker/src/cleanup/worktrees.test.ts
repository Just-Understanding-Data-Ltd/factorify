/** Which linked worktrees a clean-up removes, in temporary repositories only. */
import { closeSync, existsSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { git, makeRemote, writeFiles } from "@factorify/testing/testing";
import { onTestFinished, vi } from "vitest";
import type { LookRepo, WorktreesLook } from "./inspect-protocol";
import { openFilesNow } from "./open-files";
import { lookAtWorktrees, readWorktreeList, removeWorktrees } from "./worktrees";

const DAY = 86_400_000;

/** A checkout with a worktree for each branch, as somebody who works on several things at once has them. */
const repository = () => {
  const remote = makeRemote({ ".gitignore": "node_modules/\n*.env\n", "README.md": "start\n" });
  const repo = remote.checkout("app");
  const worktree = (name: string, files: Readonly<Record<string, string>>, { push = true }: { readonly push?: boolean } = {}) => {
    const path = join(remote.root, "worktrees", name);
    git(repo, "worktree", "add", "--quiet", "-b", name, path);
    writeFiles(path, files);
    git(path, "add", ".");
    git(path, "commit", "--quiet", "--message", name);
    if (push) git(path, "push", "--quiet", "--set-upstream", "origin", name);
    return path;
  };
  /** Who merges into main, as a person does on the remote. */
  const author = join(remote.root, "author");
  return { ...remote, repo, author, worktree };
};

const ruleFor = (repo: string, over: Partial<LookRepo> = {}): LookRepo => ({
  repo,
  remote: "origin",
  defaultBranch: "",
  mergedBy: ["tip", "content"],
  fetch: true,
  minAgeMs: DAY,
  unchangedMs: DAY,
  ignoredMayGo: ["node_modules"],
  inside: [],
  ...over,
});
/** As if ten days had passed since the worktrees were made. */
const lookAt = (repos: ReadonlyArray<LookRepo>, over: Partial<WorktreesLook> = {}): WorktreesLook => ({
  command: "worktrees-look",
  nowMs: Date.now() + 10 * DAY,
  deadlineMs: Date.now() + 60_000,
  workerPid: process.pid,
  ownFolders: [],
  repos,
  ...over,
});

// Each test makes repositories and runs git many times over, which takes a while on a busy machine.
describe("a clean-up of worktrees", { timeout: 90_000 }, () => {
  // @spec INV-CLEAN-008
  it("removes only clean worktrees whose branch is pushed and merged, by its last commit or by all its changes, and keeps their branches", () => {
    const { repo, worktree, author, root } = repository();
    const merged = worktree("merged", { "merged.txt": "m\n", "node_modules/x/index.js": "x" });
    const squashed = worktree("squashed", { "squashed.txt": "s\n" });
    const dirty = worktree("dirty", { "dirty.txt": "d\n" });
    const unpushed = worktree("unpushed", { "unpushed.txt": "u\n" }, { push: false });
    const secret = worktree("secret", { "secret.txt": "s\n", "local.env": "TOKEN=1" });
    const notMerged = worktree("waiting", { "waiting.txt": "w\n" });
    git(author, "fetch", "--quiet", "origin");
    for (const branch of ["merged", "dirty", "unpushed", "secret"]) if (branch !== "unpushed") git(author, "merge", "--quiet", "--no-edit", `origin/${branch}`);
    writeFiles(author, { "squashed.txt": "s\n" });
    git(author, "add", ".");
    git(author, "commit", "--quiet", "--message", "squashed");
    git(author, "push", "--quiet", "origin", "HEAD:main");
    writeFiles(dirty, { "dirty.txt": "changed\n" });
    writeFiles(unpushed, { "unpushed.txt": "u\n" });

    const request = lookAt([ruleFor(repo)]);
    const looked = lookAtWorktrees(request, openFilesNow(process.pid));
    expect(looked.refused).toBeUndefined();
    expect(looked.worktrees.map(({ path, mergedBy }) => `${path.slice(root.length + 1)} ${mergedBy}`).sort()).toEqual(["worktrees/merged tip", "worktrees/squashed content"]);
    expect(Object.fromEntries(looked.kept.map(({ reason, count }) => [reason, count]))).toEqual({ dirty: 1, unpushed: 1, ignored_files: 1, not_merged: 1 });

    const removed = removeWorktrees({ ...request, command: "worktrees-remove", worktrees: looked.worktrees }, openFilesNow(process.pid));
    expect(removed).toMatchObject({ removed: { count: 2 }, kept: [], failed: [] });
    expect([merged, squashed].map(existsSync)).toEqual([false, false]);
    expect([dirty, unpushed, secret, notMerged].map(existsSync)).toEqual([true, true, true, true]);
    expect(git(repo, "branch", "--list", "merged", "squashed")).toContain("merged");
  });

  // @spec INV-CLEAN-008
  it("keeps a worktree that is young, quiet for too short a time, locked, open, outside the folders named, or changed since its plan", () => {
    const { repo, worktree, author, root } = repository();
    const names = ["young", "locked", "open", "changed"];
    const paths = Object.fromEntries(names.map((name) => [name, worktree(name, { [`${name}.txt`]: name })]));
    git(author, "fetch", "--quiet", "origin");
    for (const name of names) git(author, "merge", "--quiet", "--no-edit", `origin/${name}`);
    git(author, "push", "--quiet", "origin", "HEAD:main");
    git(repo, "worktree", "lock", paths.locked ?? "");
    const fd = openSync(join(paths.open ?? "", "open.txt"), "r");
    onTestFinished(() => closeSync(fd));

    const young = lookAtWorktrees(lookAt([ruleFor(repo, { minAgeMs: 30 * DAY })]), openFilesNow(process.pid));
    expect(young.worktrees).toEqual([]);
    expect(young.kept.find(({ reason }) => reason === "young")?.count).toBe(2);
    const outside = lookAtWorktrees(lookAt([ruleFor(repo, { inside: [join(root, "elsewhere")] })]), openFilesNow(process.pid));
    expect(Object.fromEntries(outside.kept.map(({ reason, count }) => [reason, count]))).toEqual({ locked: 1, outside: 3 });

    const request = lookAt([ruleFor(repo)]);
    const looked = lookAtWorktrees(request, openFilesNow(process.pid));
    expect(looked.worktrees.map(({ branch }) => branch).sort()).toEqual(["changed", "young"]);
    expect(Object.fromEntries(looked.kept.map(({ reason, count }) => [reason, count]))).toEqual({ locked: 1, open: 1 });
    writeFiles(paths.changed ?? "", { "more.txt": "more" });
    git(paths.changed ?? "", "add", ".");
    git(paths.changed ?? "", "commit", "--quiet", "--message", "more");
    const removed = removeWorktrees({ ...request, command: "worktrees-remove", worktrees: looked.worktrees }, openFilesNow(process.pid));
    expect(removed.removed.count).toBe(1);
    expect(removed.kept.map(({ reason }) => reason)).toEqual(["changed"]);
  });

  // @spec INV-CLEAN-008
  it("fetches without pruning, also where git is set to prune, so that a squash-merged branch deleted on the remote still shows it was pushed", () => {
    const { repo, worktree, author, root } = repository();
    const squashed = worktree("squashed", { "squashed.txt": "s\n" });
    writeFiles(author, { "squashed.txt": "s\n" });
    git(author, "add", ".");
    git(author, "commit", "--quiet", "--message", "Squashed (#1)");
    // Merged by its changes, and its branch deleted on the remote, as a forge does once a pull request is merged.
    git(author, "push", "--quiet", "origin", "HEAD:main", ":squashed");
    const settings = join(root, "gitconfig");
    writeFileSync(settings, "[fetch]\n\tprune = true\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", settings);

    const request = lookAt([ruleFor(repo)]);
    const looked = lookAtWorktrees(request, openFilesNow(process.pid));
    expect(looked.worktrees.map(({ branch, mergedBy }) => `${branch} ${mergedBy}`)).toEqual(["squashed content"]);
    expect(git(repo, "branch", "--remotes", "--list", "origin/squashed")).toBe("origin/squashed");
    expect(removeWorktrees({ ...request, command: "worktrees-remove", worktrees: looked.worktrees }, openFilesNow(process.pid))).toMatchObject({ removed: { count: 1 }, failed: [] });
    expect(existsSync(squashed)).toBe(false);
  });

  it("reads the list of worktrees that git gives, with odd names and all", () => {
    const listed = readWorktreeList("worktree /src/app\0HEAD abc\0branch refs/heads/main\0\0worktree /src/wt/a b\0HEAD def\0branch refs/heads/feature/a\0locked\0\0worktree /src/wt/c\0HEAD 123\0detached\0prunable gitdir file points to non-existent location\0\0");
    expect(listed).toEqual([
      { path: "/src/app", head: "abc", branch: "main", locked: false, prunable: false, bare: false },
      { path: "/src/wt/a b", head: "def", branch: "feature/a", locked: true, prunable: false, bare: false },
      { path: "/src/wt/c", head: "123", branch: "", locked: false, prunable: true, bare: false },
    ]);
  });
});
