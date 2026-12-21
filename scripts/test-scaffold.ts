import { spawn, type ChildProcess, execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { isDatabaseProvider, scaffoldDatabase } from "./scaffold-database-lib";
let active: ChildProcess | undefined;
let interrupted = false;
const stop = () => {
  interrupted = true;
  if (active?.pid) {
    try {
      process.kill(-active.pid, "SIGTERM");
    } catch {
      active.kill("SIGTERM");
    }
  }
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
const command = (program: string, args: string[], cwd: string) =>
  new Promise<void>((done, reject) => {
    if (interrupted) {
      reject(new Error("Scaffold validation interrupted"));
      return;
    }
    active = spawn(program, args, { cwd, stdio: "inherit", detached: true });
    active.once("error", reject);
    active.once("exit", (code) => {
      active = undefined;
      if (code === 0 && !interrupted) done();
      else
        reject(
          new Error("Scaffold validation command failed or was interrupted"),
        );
    });
  });
const exec = promisify(execFile);
const root = process.cwd();
const status = (await exec("git", ["status", "--porcelain"])).stdout.trim();
if (status)
  throw new Error(
    "Commit the source before validating a fresh scaffold checkout",
  );
const selected = process.argv[process.argv.indexOf("--database") + 1];
if (!isDatabaseProvider(selected))
  throw new Error("Usage: pnpm test:scaffold --database d1|postgres");
const sha = (await exec("git", ["rev-parse", "HEAD"])).stdout.trim();
const branch = `validation/scaffold-${crypto.randomUUID()}`;
const created = await exec("pnpm", [
  "exec",
  "tsx",
  "scripts/worktree/create.ts",
  branch,
  sha,
  "--no-setup",
]);
const directory = created.stdout.trim().split("\n").at(-1);
if (!directory) throw new Error("scripts/worktree/create.ts printed no worktree path");
try {
  await scaffoldDatabase(directory, selected, false);
  for (const [name, scope, fields] of [
    [
      "fixture-notes",
      "organization",
      "title:text,priority:integer,published:boolean",
    ],
    [
      "fixture-assets",
      "workspace",
      "title:text,priority:integer,published:boolean",
    ],
    ["fixture-reports", "organization", "title:text"],
  ])
    await command(
      "pnpm",
      [
        "exec",
        "tsx",
        "scripts/scaffold-domain.ts",
        name,
        "--scope",
        scope,
        "--fields",
        fields,
        "--no-generate",
      ],
      directory,
    );
  const storeFlag = process.argv.indexOf("--store-dir");
  const store = storeFlag >= 0 ? process.argv[storeFlag + 1] : undefined;
  await command(
    "pnpm",
    [
      "install",
      "--prefer-offline",
      "--no-frozen-lockfile",
      ...(store ? ["--store-dir", resolve(root, store)] : []),
    ],
    directory,
  );
  for (const args of [
    ["db:generate"],
    ["type-check"],
    ["lint:oxlint"],
    ["lint:project"],
    ["lint:effect"],
    [
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.integration.config.ts",
      "--configLoader",
      "runner",
      ...["fixture-notes", "fixture-assets", "fixture-reports"].flatMap(
        (name) => [
          `packages/application/src/operations/${name}.integration.test.ts`,
          `apps/api/src/${name}.integration.test.ts`,
        ],
      ),
    ],
  ])
    await command("pnpm", args, directory);
  const registered = await readFile(
    `${directory}/packages/application/src/resources.ts`,
    "utf8",
  );
  if (
    !registered.includes("fixture_notesResource") ||
    !registered.includes("fixture_assetsResource")
  )
    throw new Error("Missing registered CRUD resources");
  console.log(`Fresh ${selected} scaffold validated from ${sha}`);
} finally {
  await exec("git", ["worktree", "remove", "--force", directory], {
    cwd: root,
  });
  await exec("git", ["branch", "-D", branch], { cwd: root });
}
