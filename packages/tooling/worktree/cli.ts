import { execFileSync } from "node:child_process";
import { describeServer, findLeftovers, listServers, reapServers, stopServers, uptime } from "./servers.ts";
import { addWorktree, git, listWorktrees, removeWorktree, setupWorktree } from "./worktree.ts";

const USAGE = `Usage:
  pnpm worktree create <branch> [base]   a new branch in .worktrees/, installed and set up
  pnpm worktree setup                    set up the worktree you are in, however it was made
  pnpm worktree list                     every checkout, its port and the servers that run in it
  pnpm worktree stop [branch]            stop the servers of a worktree: the one you are in, or the branch's
  pnpm worktree reap [--dry-run]         stop servers whose worktree is gone or merged, and those of killed test runs
  pnpm worktree remove <branch>          remove a finished worktree`;

const pnpm = (cwd: string, ...args: ReadonlyArray<string>) => {
  execFileSync("pnpm", args, { cwd, stdio: "inherit" });
};

const prepare = async (path: string) => {
  const { port } = await setupWorktree(path);
  pnpm(path, "--filter", "@factorify/workbench", "build");
  console.log(`\nReady: ${path}\n  cd ${path} && pnpm dev   # http://127.0.0.1:${port === undefined ? "" : port + 1}`);
};

/** The servers of one checkout. Those of the main one may be what this machine really runs on, so only `pnpm dev` counts there. */
const stop = async (branch: string | undefined) => {
  const here = git(process.cwd(), "rev-parse", "--show-toplevel");
  const worktree = listWorktrees(here).find((entry) => (branch === undefined ? entry.path === here : entry.branch === branch));
  if (worktree === undefined) throw new Error(`No checkout has the branch ${branch}`);
  const servers = listServers(here).filter(({ name, checkout }) => checkout === worktree.path && (!worktree.main || name === "pnpm dev"));
  await stopServers(servers);
  console.log(servers.length === 0 ? "Nothing runs there." : servers.map((server) => `Stopped the ${describeServer(server)}.`).join("\n"));
};

const [action, branch, base = "HEAD"] = process.argv.slice(2);
try {
  if (action === "create" && branch !== undefined) {
    const path = addWorktree(process.cwd(), branch, base);
    console.log(`Created ${path}. If a later step fails, fix it and run \`pnpm worktree setup\` there.`);
    pnpm(path, "install", "--frozen-lockfile");
    await prepare(path);
  } else if (action === "setup") {
    await prepare(process.cwd());
  } else if (action === "list") {
    const servers = listServers(process.cwd());
    for (const entry of listWorktrees(process.cwd())) {
      console.log(`${entry.port ?? "not set up"}\t${entry.branch ?? "(no branch)"}\t${entry.path}`);
      for (const server of servers.filter(({ checkout }) => checkout === entry.path)) console.log(`\t${server.name} (${uptime(server)})`);
    }
  } else if (action === "stop") {
    await stop(branch);
  } else if (action === "reap") {
    const dryRun = branch === "--dry-run";
    const leftovers = dryRun ? findLeftovers(process.cwd()) : await reapServers(process.cwd());
    for (const { server, why } of leftovers) console.log(`${dryRun ? "Would stop" : "Stopped"} the ${describeServer(server)}: ${why}.`);
    if (leftovers.length === 0) console.log("No servers are left over.");
  } else if (action === "remove" && branch !== undefined) {
    const removed = await removeWorktree(process.cwd(), branch);
    console.log(`Removed ${removed.path}.${removed.branchKept ? ` Kept the branch ${branch}: git does not see it as merged.` : ""}`);
  } else {
    console.error(USAGE);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
