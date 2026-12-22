/**
 * `pnpm dev`: the control plane and the workbench of this checkout, which both follow changes to their code. It
 * stops servers that are left over first, and sets up a worktree that has no ports of its own yet.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describeServer, listServers, reapServers, uptime } from "./servers.ts";
import { runTogether } from "./together.ts";
import { DEV_ENV_FILE, git, listWorktrees, MAIN_PORT, portFree, setupWorktree } from "./worktree.ts";

const root = git(process.cwd(), "rev-parse", "--show-toplevel");

const start = async (): Promise<void> => {
  if (!process.env["FACTORIFY_KEEP_SERVERS"]) {
    for (const { server, why } of await reapServers(root)) console.log(`Stopped the ${describeServer(server)}: ${why}.`);
  }
  const worktree = listWorktrees(root).find(({ path }) => path === root);
  if (worktree?.main === false && worktree.port === undefined) await setupWorktree(root);
  if (existsSync(join(root, DEV_ENV_FILE))) process.loadEnvFile(join(root, DEV_ENV_FILE));
  const controlPlane = Number(process.env["FACTORIFY_PORT"] ?? MAIN_PORT);
  const workbench = Number(process.env["FACTORIFY_WORKBENCH_PORT"] ?? MAIN_PORT + 1);

  const running = listServers(root).find(({ name, checkout }) => checkout === root && name === "pnpm dev");
  if (running !== undefined) {
    console.log(`Already running (${uptime(running)}): http://127.0.0.1:${workbench}\nIt follows changes to the code. \`pnpm worktree stop\` stops it.`);
    return;
  }
  for (const port of [controlPlane, workbench]) {
    if (!(await portFree(port))) throw new Error(`Port ${port} is in use. Stop what uses it, or choose other ports with FACTORIFY_PORT and FACTORIFY_WORKBENCH_PORT.`);
  }

  console.log(`Workbench: http://127.0.0.1:${workbench} (control plane: http://127.0.0.1:${controlPlane})`);
  const failed = await runTogether([
    {
      name: "control plane",
      run: [join(root, "node_modules/.bin/tsx"), "watch", "--clear-screen=false", "apps/control-plane/src/index.ts"],
      cwd: root,
      env: { FACTORIFY_BIND_HOST: "127.0.0.1", FACTORIFY_SQLITE_PATH: process.env["FACTORIFY_SQLITE_PATH"] ?? ".factorify/local.db" },
    },
    { name: "workbench", run: [join(root, "apps/workbench/node_modules/.bin/vite")], cwd: join(root, "apps/workbench") },
  ]);
  if (failed !== undefined) throw new Error(`The ${failed} ended, so the rest was stopped too.`);
};

try {
  await start();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
