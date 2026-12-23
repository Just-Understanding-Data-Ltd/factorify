import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git } from "@factorify/testing/testing";
import { commit, repository } from "./testing.ts";
import { addWorktree, DEV_ENV_FILE, listWorktrees, removeWorktree, setupWorktree } from "./worktree";

let main = "";
let settings = "";

beforeEach(() => {
  main = repository({
    "verticals/example/index.ts": "export {};\n",
    "verticals/private/index.ts": "export const secret = 1;\n",
    ".factorify/owner.toml": "[spend]\nenforced = true\n",
  });
  settings = join(main, ".factorify", "owner.toml");
});
afterEach(() => rmSync(main, { recursive: true, force: true }));

// Each test runs git many times, which takes seconds on a busy machine.
describe("parallel worktrees", { timeout: 30_000 }, () => {
  it("gives worktrees set up at the same moment different ports", async () => {
    const paths = ["feat/a", "feat/b", "feat/c", "feat/d"].map((branch) => addWorktree(main, branch, "HEAD"));
    const ports = (await Promise.all(paths.map((path) => setupWorktree(path, settings)))).map((entry) => entry.port);
    expect(new Set([4310, ...ports]).size).toBe(5);
    expect(listWorktrees(main).map((entry) => entry.port)).toEqual([4310, ...ports]);
  });

  it("skips a port another program is using", async () => {
    const path = addWorktree(main, "feat/a", "HEAD");
    const first = (await setupWorktree(path, settings)).port ?? 0;
    rmSync(join(path, DEV_ENV_FILE));
    const server = createServer();
    await new Promise<void>((done) => server.listen(first, "127.0.0.1", done));
    try {
      expect((await setupWorktree(path, settings)).port).not.toBe(first);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("keeps its ports and settings when set up again, and starts from the owner's settings", async () => {
    const path = addWorktree(main, "feat/a", "HEAD");
    const first = await setupWorktree(path, settings);
    const own = join(path, ".factorify/config.toml");
    expect(readFileSync(own, "utf8")).toContain("enforced = true");
    writeFileSync(own, "# changed here\n");
    expect(await setupWorktree(path, settings)).toEqual(first);
    expect(readFileSync(own, "utf8")).toBe("# changed here\n");
    expect(readFileSync(settings, "utf8")).toContain("enforced = true");
  });

  it("links private verticals, and removing the worktree leaves the originals alone", async () => {
    const path = addWorktree(main, "feat/a", "HEAD");
    await setupWorktree(path, settings);
    expect(lstatSync(join(path, "verticals/private")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(path, "verticals/example")).isSymbolicLink()).toBe(false);
    expect(await removeWorktree(main, "feat/a")).toEqual({ path, branchKept: false });
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(join(main, "verticals/private/index.ts"), "utf8")).toContain("secret");
  });

  it("refuses to set up the main checkout", async () => {
    await expect(setupWorktree(main, settings)).rejects.toThrow("main checkout");
  });

  it("refuses to remove uncommitted work, a running worktree or a vertical that exists nowhere else", async () => {
    const path = addWorktree(main, "feat/a", "HEAD");
    const { port = 0 } = await setupWorktree(path, settings);

    writeFileSync(join(path, "draft.txt"), "unsaved");
    await expect(removeWorktree(main, "feat/a")).rejects.toThrow();
    rmSync(join(path, "draft.txt"));

    const server = createServer();
    await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
    await expect(removeWorktree(main, "feat/a")).rejects.toThrow("still running");
    await new Promise((done) => server.close(done));

    mkdirSync(join(path, "verticals/new-one"));
    await expect(removeWorktree(main, "feat/a")).rejects.toThrow("verticals/new-one");
    await expect(removeWorktree(path, "feat/a")).rejects.toThrow("another checkout");
    expect(existsSync(path)).toBe(true);
  });

  it("keeps a branch that is not merged", async () => {
    const path = addWorktree(main, "feat/a", "HEAD");
    commit(path, { "work.txt": "done" });
    expect((await removeWorktree(main, "feat/a")).branchKept).toBe(true);
    expect(git(main, "branch", "--list", "feat/a")).toContain("feat/a");
  });
});
