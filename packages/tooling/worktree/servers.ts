/**
 * Finds and stops development servers that nobody needs any more, so that they don't pile up while several
 * features are built in parallel. Those are the servers of a worktree that is gone or whose branch is merged, and
 * what a test run left behind when it was killed. `pnpm dev` stops them each time, the tests once an hour.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { git, listWorktrees, type Worktree } from "./worktree.ts";

const HOUR = 3_600_000;

export interface Process {
  readonly pid: number;
  readonly parent: number;
  /** As `ps` writes it. With the command, it tells a process from a later one that got the same id. */
  readonly started: string;
  readonly command: string;
}

export interface Server {
  readonly name: string;
  /** The checkout that it runs in, or the folder where that was. */
  readonly checkout: string;
  readonly processes: ReadonlyArray<Process>;
}

export interface Leftover {
  readonly server: Server;
  readonly why: string;
}

/** What each of our servers has on its command line. What only starts one, such as pnpm, ends with it. */
const SERVERS = [
  ["pnpm dev", /packages\/tooling\/worktree\/dev\.ts(\s|$)/],
  ["control plane", /apps\/control-plane\/src\/index\.ts(\s|$)/],
  ["worker", /apps\/cli\/src\/factorify-cli\.ts worker start(\s|$)/],
  ["workbench", /\/vite\/bin\/vite\.js(\s|$)/],
  ["tests", /\/vitest\.mjs(\s|$)/],
] as const;

/** An installed service names the file with its settings. `factorify uninstall` stops one of those. */
const INSTALLED = /\s--env-file=/;

/** The folder of a test file's programs, with the id of the process that runs the file: see `no-agents.ts`. */
const TEST_FOLDER = /^.*?\/factorify-tests-(\d+)-\w+/;

const run = (program: string, args: ReadonlyArray<string>, env = process.env): string =>
  spawnSync(program, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env, stdio: ["ignore", "pipe", "ignore"] }).stdout ?? "";

export const listProcesses = (): ReadonlyArray<Process> =>
  run("ps", ["-Aww", "-o", "pid=", "-o", "ppid=", "-o", "lstart=", "-o", "command="], { ...process.env, LC_ALL: "C" })
    .split("\n")
    .flatMap((line) => {
      const [, pid, parent, started, command] = /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line) ?? [];
      return started === undefined || command === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), started, command }];
    });

/** The process that asks, and those that started it, from the nearest on. */
export const ancestry = (processes: ReadonlyArray<Process>): ReadonlyArray<Process> => {
  const family: Array<Process> = [];
  for (let pid = process.pid; ; ) {
    const next = processes.find((candidate) => candidate.pid === pid);
    if (next === undefined || family.includes(next)) return family;
    family.push(next);
    pid = next.parent;
  }
};

/** The folder that each process works in. One that was deleted is still named. */
const foldersOf = (processes: ReadonlyArray<Process>): ReadonlyMap<number, string> => {
  const folders = new Map<number, string>();
  if (process.platform !== "darwin") {
    for (const { pid } of processes) {
      try {
        folders.set(pid, readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, ""));
      } catch {
        // It has ended, or it is somebody else's.
      }
    }
    return folders;
  }
  let pid = 0;
  for (const line of run("lsof", ["-a", "-d", "cwd", "-p", processes.map((entry) => entry.pid).join(","), "-Fpn"]).split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("n")) folders.set(pid, line.slice(1));
  }
  return folders;
};

const real = (path: string): string => {
  if (existsSync(path)) return realpathSync(path);
  return dirname(path) === path ? path : join(real(dirname(path)), basename(path));
};

const contains = (folder: string, path: string): boolean => `${path}${sep}`.startsWith(`${folder}${sep}`);

/** Where `pnpm worktree`, Claude Code and T3 Code keep a repository's worktrees. */
const worktreeFolders = (main: string): ReadonlyArray<string> =>
  [join(main, ".worktrees"), join(main, ".claude/worktrees"), join(homedir(), ".t3/worktrees", basename(main))].map(real);

const survey = (cwd: string) => {
  const worktrees = listWorktrees(cwd).map((worktree) => ({ ...worktree, path: real(worktree.path) }));
  const main = worktrees.find((worktree) => worktree.main)?.path ?? "";
  const processes = listProcesses();
  const family = ancestry(processes);
  const programs = processes.filter((entry) => /^(\S*\/)?node\s/.test(entry.command) && !family.includes(entry));
  const folders = foldersOf(programs);

  const checkoutOf = (folder: string): string | undefined => {
    const listed = worktrees.map(({ path }) => path).filter((path) => contains(path, folder));
    // Git forgets a worktree that is gone, but it was in one of the usual places.
    const kept = worktreeFolders(main)
      .filter((parent) => contains(parent, folder) && parent !== folder)
      .map((parent) => join(parent, relative(parent, folder).split(sep)[0] ?? ""));
    // The main checkout may hold the others, so the nearest one is meant.
    return [...listed, ...kept].sort((one, other) => other.length - one.length)[0];
  };

  const servers = new Map<string, Server>();
  const add = (name: string, checkout: string, entry: Process) => {
    const key = `${name}\n${checkout}`;
    servers.set(key, { name, checkout, processes: [...(servers.get(key)?.processes ?? []), entry] });
  };
  for (const entry of programs) {
    const folder = folders.get(entry.pid) ?? "";
    const testFolder = [folder, ...entry.command.split(/\s+/)].map((path) => TEST_FOLDER.exec(path)?.[0]).find((path) => path !== undefined);
    if (testFolder !== undefined) {
      add("program of a test", real(testFolder), entry);
      continue;
    }
    const name = SERVERS.find(([, command]) => command.test(entry.command))?.[0];
    const checkout = checkoutOf(folder);
    if (name !== undefined && checkout !== undefined && !INSTALLED.test(entry.command)) add(name, checkout, entry);
  }
  return { worktrees, processes, servers: [...servers.values()] };
};

/** The servers that run in the checkouts of this repository. */
export const listServers = (cwd: string): ReadonlyArray<Server> => survey(cwd).servers;

const startTimes = ({ processes }: Server): ReadonlyArray<number> => processes.map(({ started }) => Date.parse(started));

export type MergedOnGitHub = (path: string, branch: string, head: string) => boolean;

/** A squashed or rebased branch is merged without git knowing. Its pull request says so, for exactly these commits. */
const askGitHub: MergedOnGitHub = (path, branch, head) =>
  spawnSync(
    "gh",
    ["pr", "list", "--head", branch, "--state", "all", "--json", "state,headRefOid", "--jq", `any(.[]; .state == "MERGED" and .headRefOid == "${head}") and all(.[]; .state != "OPEN")`],
    { cwd: path, encoding: "utf8", timeout: 5_000 },
  ).stdout?.trim() === "true";

/** Whether all that a worktree holds is in the main branch: commits of its own, and nothing that is not saved. */
const isMerged = ({ path, branch }: Worktree, mergedOnGitHub: MergedOnGitHub): boolean => {
  if (branch === undefined || git(path, "--no-optional-locks", "status", "--porcelain") !== "") return false;
  // The branch of a new worktree is in the main branch too: nothing was added to it yet.
  if (!git(path, "reflog", "show", "--format=%gs", branch).split("\n").some((entry) => entry.startsWith("commit"))) return false;
  const head = git(path, "rev-parse", "HEAD");
  const inMain = ["main", "origin/main"].some((name) => spawnSync("git", ["-C", path, "merge-base", "--is-ancestor", head, name]).status === 0);
  return inMain || mergedOnGitHub(path, branch, head);
};

interface Options {
  readonly now?: number | undefined;
  readonly mergedOnGitHub?: MergedOnGitHub | undefined;
}

/** The servers that nobody needs any more. Never those of the main checkout or of the one that `cwd` is in. */
export const findLeftovers = (cwd: string, { now = Date.now(), mergedOnGitHub = askGitHub }: Options = {}): ReadonlyArray<Leftover> => {
  const { worktrees, processes, servers } = survey(cwd);
  const here = real(git(cwd, "rev-parse", "--show-toplevel"));
  const finished = new Map<string, boolean>();
  const isFinished = (worktree: Worktree): boolean => {
    const { path } = worktree;
    // A server that started a moment ago says that somebody works there.
    const inUse = () => servers.some((server) => server.checkout === path && startTimes(server).some((started) => now - started < HOUR));
    if (!finished.has(path)) finished.set(path, !worktree.main && path !== here && !inUse() && isMerged(worktree, mergedOnGitHub));
    return finished.get(path) === true;
  };
  return servers.flatMap((server): ReadonlyArray<Leftover> => {
    const { checkout } = server;
    const owner = TEST_FOLDER.exec(checkout)?.[1];
    if (owner !== undefined) return processes.some(({ pid }) => pid === Number(owner)) ? [] : [{ server, why: "its test run has ended" }];
    if (!existsSync(checkout)) return [{ server, why: "its worktree is gone" }];
    const worktree = worktrees.find(({ path }) => path === checkout);
    return worktree !== undefined && isFinished(worktree) ? [{ server, why: "its branch is merged" }] : [];
  });
};

/** Asks them to end, and ends those that have not after `patience` milliseconds. */
export const stopServers = async (servers: ReadonlyArray<Server>, patience = 8_000): Promise<void> => {
  const processes = servers.flatMap((server) => server.processes);
  const left = () => {
    const now = processes.length === 0 ? [] : listProcesses();
    return processes.filter((one) => now.some((other) => other.pid === one.pid && other.started === one.started && other.command === one.command));
  };
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    for (const { pid } of left()) {
      try {
        process.kill(pid, signal);
      } catch {
        // It ended by itself.
      }
    }
    for (const deadline = Date.now() + patience; Date.now() < deadline && left().length > 0; ) await sleep(100);
  }
};

/** Stops what `findLeftovers` finds, and answers what that was. */
export const reapServers = async (cwd: string, options: Options = {}): Promise<ReadonlyArray<Leftover>> => {
  const leftovers = findLeftovers(cwd, options);
  await stopServers(leftovers.map(({ server }) => server));
  return leftovers;
};

/** "up 3 h" */
export const uptime = (server: Server, now = Date.now()): string => {
  const minutes = Math.floor((now - Math.min(...startTimes(server))) / 60_000);
  if (minutes < 60) return `up ${minutes} min`;
  return minutes < 48 * 60 ? `up ${Math.floor(minutes / 60)} h` : `up ${Math.floor(minutes / (24 * 60))} days`;
};

/** "control plane of feat-example (up 3 h)" */
export const describeServer = (server: Server): string => `${server.name} of ${basename(server.checkout)} (${uptime(server)})`;
