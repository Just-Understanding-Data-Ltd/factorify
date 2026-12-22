/**
 * Parallel checkouts. Each linked git worktree gets its own ports, database, settings and finished
 * files, so several can run at once. The ports are written to `.factorify/dev.env`, which the
 * `pnpm factorify*` scripts and the workbench's dev server read. The main checkout has no such
 * file and keeps the default ports.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";

export const DEV_ENV_FILE = ".factorify/dev.env";
export const MAIN_PORT = 4310;
const PORT_STEP = 10;
const MAX_WORKTREES = 200;

export interface Worktree {
  readonly path: string;
  readonly branch: string | undefined;
  readonly main: boolean;
  /** The control plane's port, or undefined when the worktree has not been set up. */
  readonly port: number | undefined;
}

export const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const devPort = (path: string): number | undefined => {
  const file = join(path, DEV_ENV_FILE);
  if (!existsSync(file)) return undefined;
  const port = Number(parseEnv(readFileSync(file, "utf8"))["FACTORIFY_PORT"]);
  return Number.isInteger(port) && port > 0 ? port : undefined;
};

/** Every checkout of this repository. Git lists the main one first. */
export const listWorktrees = (cwd: string): ReadonlyArray<Worktree> =>
  git(cwd, "worktree", "list", "--porcelain")
    .split("\n\n")
    .flatMap((block, index) => {
      const field = (name: string) =>
        block.split("\n").find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
      const path = field("worktree");
      if (path === undefined) return [];
      const main = index === 0;
      return [{ path, branch: field("branch")?.replace("refs/heads/", ""), main, port: main ? MAIN_PORT : devPort(path) }];
    });

const mainCheckout = (cwd: string): Worktree => {
  const main = listWorktrees(cwd).find((entry) => entry.main);
  if (main === undefined) throw new Error("This is not a git checkout");
  return main;
};

export const portFree = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });

/** One setup at a time across all checkouts, so two agents starting together never pick one port. */
const withLock = async <A>(cwd: string, action: () => Promise<A>): Promise<A> => {
  const lock = join(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"), "factorify-worktree.lock");
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (!existsSync(lock) && Date.now() < deadline) continue;
      if (Date.now() > deadline) throw new Error(`Another worktree setup holds ${lock}. Delete that folder if none is running.`, { cause: error });
      await sleep(50);
    }
  }
  try {
    return await action();
  } finally {
    rmdirSync(lock);
  }
};

const allocatePort = async (cwd: string): Promise<number> => {
  const taken = new Set(listWorktrees(cwd).map((entry) => entry.port));
  for (let slot = 1; slot <= MAX_WORKTREES; slot++) {
    const port = MAIN_PORT + slot * PORT_STEP;
    if (!taken.has(port) && (await portFree(port)) && (await portFree(port + 1))) return port;
  }
  throw new Error("No free ports for another worktree. Remove one you have finished with.");
};

/** The private verticals of a checkout: real folders git ignores. */
const privateVerticals = (path: string): ReadonlyArray<string> => {
  const folder = join(path, "verticals");
  if (!existsSync(folder)) return [];
  const tracked = new Set(git(path, "ls-files", "verticals").split("\n").map((file) => file.split("/")[1]));
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !tracked.has(entry.name))
    .map((entry) => entry.name);
};

const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * Give a linked worktree its own ports and settings, and link the main checkout's private
 * verticals into it. Safe to run again: it keeps the ports and settings it already has.
 */
export const setupWorktree = async (
  cwd: string,
  settingsPath = process.env["FACTORIFY_CONFIG_PATH"] ?? join(homedir(), ".config/factorify/config.toml"),
): Promise<Worktree> => {
  const path = git(cwd, "rev-parse", "--show-toplevel");
  const main = mainCheckout(path);
  if (realpathSync(main.path) === realpathSync(path)) {
    throw new Error("This is the main checkout. It uses the default ports and needs no setup.");
  }
  const port = await withLock(path, async () => {
    const existing = devPort(path);
    if (existing !== undefined) return existing;
    const chosen = await allocatePort(path);
    const url = `http://127.0.0.1:${chosen}`;
    mkdirSync(join(path, ".factorify"), { recursive: true });
    writeFileSync(
      join(path, DEV_ENV_FILE),
      [
        "# Written by `pnpm worktree setup`. Anything already set in your shell wins over it.",
        `FACTORIFY_PORT=${chosen}`,
        `FACTORIFY_WORKBENCH_PORT=${chosen + 1}`,
        `FACTORIFY_URL=${url}`,
        `FACTORIFY_CONTROL_PLANE_URL=${url}`,
        "FACTORIFY_CONFIG_PATH=.factorify/config.toml",
        "",
      ].join("\n"),
    );
    return chosen;
  });
  // Start from the owner's settings, so spend limits carry over, but never write back to them.
  const settings = join(path, ".factorify/config.toml");
  if (!existsSync(settings) && existsSync(settingsPath)) copyFileSync(settingsPath, settings);
  // Linked, not copied: git deletes ignored files with a worktree, and edits to a copy would go too.
  for (const name of privateVerticals(main.path)) {
    const link = join(path, "verticals", name);
    if (!present(link)) symlinkSync(join(main.path, "verticals", name), link, "dir");
  }
  return { path, branch: git(path, "branch", "--show-current") || undefined, main: false, port };
};

/** Add a worktree for a new branch under the main checkout's `.worktrees/`. */
export const addWorktree = (cwd: string, branch: string, base: string): string => {
  git(cwd, "check-ref-format", "--branch", branch);
  const path = join(mainCheckout(cwd).path, ".worktrees", branch.replaceAll("/", "-"));
  git(cwd, "worktree", "add", "-b", branch, path, base);
  return path;
};

/**
 * Remove a finished worktree with its local database and files. Refuses while it is running, while
 * it has uncommitted work, or while it holds a private vertical that exists nowhere else. The
 * branch goes too once it is merged; otherwise it stays, and `branchKept` says so.
 */
export const removeWorktree = async (
  cwd: string,
  branch: string,
): Promise<{ readonly path: string; readonly branchKept: boolean }> => {
  const main = mainCheckout(cwd);
  const entry = listWorktrees(cwd).find((candidate) => candidate.branch === branch);
  if (entry === undefined || entry.main) throw new Error(`No linked worktree has the branch ${branch}`);
  if (`${realpathSync(cwd)}${sep}`.startsWith(`${realpathSync(entry.path)}${sep}`)) {
    throw new Error("Run this from another checkout, not the one being removed");
  }
  if (entry.port !== undefined && !((await portFree(entry.port)) && (await portFree(entry.port + 1)))) {
    throw new Error(`${branch} is still running on port ${entry.port} or ${entry.port + 1}. \`pnpm worktree stop ${branch}\` stops it.`);
  }
  const unsaved = privateVerticals(entry.path);
  if (unsaved.length > 0) {
    throw new Error(`Git ignores verticals/${unsaved.join(", verticals/")}, so removing the worktree would delete them. Move them to ${join(main.path, "verticals")} first.`);
  }
  git(main.path, "worktree", "remove", entry.path);
  try {
    git(main.path, "branch", "-d", branch);
    return { path: entry.path, branchKept: false };
  } catch {
    return { path: entry.path, branchKept: true };
  }
};
