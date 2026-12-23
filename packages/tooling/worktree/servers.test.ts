import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { git, writeFiles } from "@factorify/testing/testing";
import { reapBeforeTests } from "./before-tests.ts";
import { findLeftovers, listServers, reapServers, stopServers } from "./servers.ts";
import { commit, repository } from "./testing.ts";
import { addWorktree } from "./worktree.ts";

/** Stands in for every server. It ends by itself, should a test be killed before it can. */
const PROGRAM = `if (process.env.STUBBORN) process.on("SIGTERM", () => undefined);
console.log("up");
setTimeout(() => process.exit(), 60_000);
`;
const CONTROL_PLANE = "apps/control-plane/src/index.ts";
const WORKER = "apps/cli/src/factorify-cli.ts";
const VITE = "node_modules/vite/bin/vite.js";

let main = "";
beforeEach(() => {
  main = repository({ [CONTROL_PLANE]: PROGRAM, [WORKER]: PROGRAM, [VITE]: PROGRAM, "apps/workbench/index.html": "" });
});
afterEach(() => rmSync(main, { recursive: true, force: true }));

const start = async (cwd: string, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}): Promise<ChildProcess> => {
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  onTestFinished(() => void child.kill("SIGKILL"));
  await once(child.stdout, "data");
  return child;
};
const controlPlane = (checkout: string, env?: Readonly<Record<string, string>>) => start(checkout, [CONTROL_PLANE], env);
const worker = (checkout: string) => start(checkout, [WORKER, "worker", "start"]);
const workbench = (checkout: string) => start(join(checkout, "apps/workbench"), [join(checkout, VITE)]);

/** Which of them still run. The news that one ended takes a moment. */
const expectRunning = (servers: ReadonlyArray<ChildProcess>, expected: ReadonlyArray<boolean>) =>
  vi.waitFor(() => expect(servers.map(({ exitCode, signalCode }) => exitCode === null && signalCode === null)).toEqual(expected));
const inTwoHours = () => Date.now() + 2 * 3_600_000;

// Each test runs git many times, which takes seconds on a busy machine.
describe("servers that are left over", { timeout: 30_000 }, () => {
  it("are those of a worktree that is gone, wherever it was", async () => {
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "factorify-elsewhere-")));
    git(main, "worktree", "add", "-q", "-b", "feat/elsewhere", elsewhere);
    const [gone, kept] = [addWorktree(main, "feat/gone", "HEAD"), addWorktree(main, "feat/kept", "HEAD")];
    const [first, others] = await Promise.all([
      Promise.all([controlPlane(gone), worker(gone), workbench(gone)]),
      // The last one is no server: somebody may still sit in that folder.
      Promise.all([controlPlane(kept), workbench(main), start(gone, ["-e", PROGRAM])]),
    ]);
    rmSync(gone, { recursive: true });
    git(main, "worktree", "prune");
    const second = await workbench(elsewhere);
    rmSync(elsewhere, { recursive: true });

    const reaped = (await reapServers(main)).filter(({ server }) => [gone, elsewhere].includes(server.checkout));
    expect(reaped.map(({ server, why }) => `${server.name}: ${why}`).sort()).toEqual([
      "control plane: its worktree is gone",
      "workbench: its worktree is gone",
      "workbench: its worktree is gone",
      "worker: its worktree is gone",
    ]);
    await expectRunning([...first, second, ...others], [false, false, false, false, true, true, true]);
  });

  it("are those of a merged branch, an hour after the last of them started", async () => {
    const path = addWorktree(main, "feat/done", "HEAD");
    commit(path, { "work.txt": "done" });
    const server = await controlPlane(path);
    const leftovers = (from: string, now?: number) => findLeftovers(from, { now, mergedOnGitHub: () => false }).filter((found) => found.server.checkout === path);
    expect(leftovers(main, inTwoHours())).toEqual([]);

    git(main, "merge", "-q", "--no-ff", "feat/done");
    expect(leftovers(main)).toEqual([]);
    // You are using the checkout you are in, also when its branch is merged.
    expect(leftovers(path, inTwoHours())).toEqual([]);
    expect(leftovers(main, inTwoHours()).map(({ why }) => why)).toEqual(["its branch is merged"]);

    writeFiles(path, { "next.txt": "not saved" });
    expect(leftovers(main, inTwoHours())).toEqual([]);
    rmSync(join(path, "next.txt"));
    await reapServers(main, { now: inTwoHours() });
    await expectRunning([server], [false]);
  });

  it("are not those of a new worktree, which has nothing to merge yet", async () => {
    const path = addWorktree(main, "feat/new", "HEAD");
    await controlPlane(path);
    commit(main, { "elsewhere.txt": "meanwhile" });
    git(path, "merge", "-q", "--ff-only", "main");
    expect(findLeftovers(main, { now: inTwoHours(), mergedOnGitHub: () => true }).filter(({ server }) => server.checkout === path)).toEqual([]);
  });

  it("are those of a branch that only GitHub knows to be merged", async () => {
    const path = addWorktree(main, "feat/squashed", "HEAD");
    commit(path, { "work.txt": "done" });
    await controlPlane(path);
    const asked = vi.fn(() => true);
    const found = findLeftovers(main, { now: inTwoHours(), mergedOnGitHub: asked });
    expect(found.filter(({ server }) => server.checkout === path)).toHaveLength(1);
    expect(asked).toHaveBeenCalledWith(path, "feat/squashed", git(path, "rev-parse", "HEAD"));
  });

  it("are not services that somebody installed", async () => {
    const path = addWorktree(main, "feat/service", "HEAD");
    writeFiles(main, { ".factorify/service.env": "" });
    await start(path, [`--env-file=${join(main, ".factorify/service.env")}`, CONTROL_PLANE]);
    rmSync(path, { recursive: true });
    expect(listServers(main).filter(({ checkout }) => checkout === path)).toEqual([]);
  });

  it("are what a test run started, once that run is gone", async () => {
    const folder = (owner: number | undefined) => realpathSync(mkdtempSync(join(tmpdir(), `factorify-tests-${owner}-`)));
    const [ended, alive] = [folder(spawnSync(process.execPath, ["-e", ""]).pid), folder(process.pid)];
    onTestFinished(() => [ended, alive].forEach((path) => rmSync(path, { recursive: true })));
    for (const path of [ended, alive]) writeFiles(path, { "server.mjs": PROGRAM });
    const [byPath, byFolder, inUse] = await Promise.all([start("/", [join(ended, "server.mjs")]), start(ended, ["-e", PROGRAM]), start(alive, ["server.mjs"])]);
    const reaped = (await reapServers(main)).filter(({ server }) => server.checkout === ended);
    expect(reaped.map(({ why }) => why)).toEqual(["its test run has ended"]);
    await expectRunning([byPath, byFolder, inUse], [false, false, true]);
  });
});

describe("stopping servers", { timeout: 30_000 }, () => {
  it("ends one that does not listen", async () => {
    const [polite, stubborn] = await Promise.all([controlPlane(main), start(main, [WORKER, "worker", "start"], { STUBBORN: "1" })]);
    const servers = listServers(main).filter(({ checkout }) => checkout === main);
    expect(servers.map(({ name }) => name).sort()).toEqual(["control plane", "worker"]);
    await stopServers(servers, 500);
    await vi.waitFor(() => expect([polite, stubborn].map(({ signalCode }) => signalCode)).toEqual(["SIGTERM", "SIGKILL"]));
  });
});

describe("before the tests", { timeout: 30_000 }, () => {
  it("looks once an hour, and not in CI or when told to keep them", async () => {
    const leave = async () => {
      const path = addWorktree(main, "feat/gone", "HEAD");
      const server = await controlPlane(path);
      git(main, "worktree", "remove", "--force", path);
      git(main, "branch", "-D", "feat/gone");
      return server;
    };
    const first = await leave();
    await reapBeforeTests(main, { CI: "true" });
    await reapBeforeTests(main, { FACTORIFY_KEEP_SERVERS: "1" });
    await expectRunning([first], [true]);
    await reapBeforeTests(main, {});
    await expectRunning([first], [false]);
    const second = await leave();
    await reapBeforeTests(main, {});
    await expectRunning([second], [true]);
  });

  it("never fails them", async () => {
    const folder = mkdtempSync(join(tmpdir(), "factorify-no-repository-"));
    onTestFinished(() => rmSync(folder, { recursive: true }));
    const said = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    onTestFinished(() => said.mockRestore());
    await reapBeforeTests(folder, {});
    expect(said.mock.calls.join()).toContain("Could not look for servers that are left over");
    expect(existsSync(folder)).toBe(true);
  });
});
