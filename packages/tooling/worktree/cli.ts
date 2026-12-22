import { execFileSync } from "node:child_process";
import { addWorktree, listWorktrees, removeWorktree, setupWorktree } from "./worktree";

const USAGE = `Usage:
  pnpm worktree create <branch> [base]   a new branch in .worktrees/, installed and set up
  pnpm worktree setup                    set up the worktree you are in, however it was made
  pnpm worktree list                     every checkout and its port
  pnpm worktree remove <branch>          remove a finished worktree`;

const pnpm = (cwd: string, ...args: ReadonlyArray<string>) => {
  execFileSync("pnpm", args, { cwd, stdio: "inherit" });
};

const prepare = async (path: string) => {
  const { port } = await setupWorktree(path);
  pnpm(path, "--filter", "@factorify/workbench", "build");
  console.log(`\nReady: ${path}\n  cd ${path} && pnpm factorify:local   # http://127.0.0.1:${port}`);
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
    for (const entry of listWorktrees(process.cwd())) {
      console.log(`${entry.port ?? "not set up"}\t${entry.branch ?? "(no branch)"}\t${entry.path}`);
    }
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
