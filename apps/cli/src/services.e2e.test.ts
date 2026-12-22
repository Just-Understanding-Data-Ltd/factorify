/**
 * A machine from its first install to its last uninstall. The CLI, the control plane and the worker are real
 * processes, git is the real one, and only the service manager and pnpm are stand-ins. The checkout that is
 * installed and updated is a small repository whose programs run the code of this one, under its own version.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { git, must, tempDir } from "@factorify/testing/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { factorifyRemote } from "./machine/testing";

const HERE = fileURLToPath(new URL("../../..", import.meta.url));
const STAND_INS = join(HERE, "packages/testing/src/stand-ins.ts");
const code = (path: string) => JSON.stringify(pathToFileURL(join(HERE, path)).href);

/** The CLI of the checkout. It reaches no service manager, ssh or pnpm but the stand-ins. */
const cliOf = (state: string) => `import { resolve } from "node:path";
const argv = process.argv.slice(2);
// Or importing the real one would run it on the checkout that it is in.
process.argv[1] = "";
const { runAsProgram } = await import(${code("apps/cli/src/factorify-cli.ts")});
const { runProgram, thisMachine } = await import(${code("apps/cli/src/machine/machine.ts")});
const run = (program, args, options) =>
  ["git", "node", "ps", "sh"].includes(program) ? runProgram(program, args, options) : runProgram("node", [${JSON.stringify(STAND_INS)}, ${JSON.stringify(state)}, program, ...args], options);
runAsProgram(argv, { machine: { ...thisMachine(), checkout: resolve(import.meta.dirname, "../../.."), pace: "200 millis", patience: "40 seconds", run } });
`;

/** The control plane of the checkout, as its own start reads its settings. */
const PLANE = `import { resolve } from "node:path";
import { Effect } from "effect";
process.argv[1] = "";
const { startControlPlaneServer } = await import(${code("apps/control-plane/src/index.ts")});
const { codeVersion } = await import(${code("packages/config/src/index.ts")});
const { FACTORIFY_PORT, FACTORIFY_SQLITE_PATH, FACTORIFY_WORKER_TOKEN, FACTORIFY_OPERATOR_TOKEN } = process.env;
const server = await Effect.runPromise(
  startControlPlaneServer({
    host: "127.0.0.1",
    port: Number(FACTORIFY_PORT),
    dbPath: FACTORIFY_SQLITE_PATH,
    verticalsDir: resolve("verticals"),
    webDistDir: resolve("apps/workbench/dist"),
    workerBearerToken: FACTORIFY_WORKER_TOKEN,
    operatorToken: FACTORIFY_OPERATOR_TOKEN,
    version: codeVersion(process.cwd()),
  }),
);
process.on("SIGTERM", () => void Effect.runPromise(server.close()).finally(() => process.exit(0)));
`;

const freePort = async (): Promise<number> => {
  const server = createServer();
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const address = server.address();
  await new Promise((closed) => server.close(closed));
  return must(typeof address === "object" ? address?.port : undefined, "a port");
};

const setup = async () => {
  const [home, state, port] = [tempDir(), tempDir(), await freePort()];
  const remote = factorifyRemote({
    "package.json": JSON.stringify({ name: "factorify", version: "1.4.0", type: "module" }),
    "apps/cli/src/factorify-cli.ts": cliOf(state),
    "apps/control-plane/src/index.ts": PLANE,
    "verticals/example/index.ts": readFileSync(join(HERE, "apps/cli/src/test-verticals/page/index.ts"), "utf8"),
  });
  const folder = remote.checkout();
  symlinkSync(join(HERE, "node_modules"), join(folder, "node_modules"));
  onTestFinished(() => {
    for (const file of readdirSync(state).filter((name) => name.endsWith(".pid"))) {
      try {
        process.kill(Number(readFileSync(join(state, file), "utf8")), "SIGKILL");
      } catch {
        // It has ended.
      }
    }
  });

  /** Types a command in the checkout. */
  const start = (...argv: ReadonlyArray<string>) => {
    const child = spawn("node", ["--import", "tsx", "apps/cli/src/factorify-cli.ts", ...argv], {
      cwd: folder,
      env: {
        PATH: process.env["PATH"],
        HOME: home,
        TMPDIR: process.env["TMPDIR"],
        FACTORIFY_URL: `http://127.0.0.1:${port}`,
        FACTORIFY_PORT: String(port),
        FACTORIFY_SQLITE_PATH: join(home, "factorify.db"),
        FACTORIFY_WORKER_TOKEN: "worker-token-of-this-test",
        FACTORIFY_OPERATOR_TOKEN: "operator-token-of-this-test",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    onTestFinished(() => void child.kill("SIGKILL"));
    const output = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk) => (output.stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (output.stderr += String(chunk)));
    const ended = new Promise<number | null>((resolve) => child.once("close", resolve));
    return { child, output, ended };
  };
  /** Types a command that has to work, and answers what it printed. */
  const factorify = async (...argv: ReadonlyArray<string>) => {
    const { output, ended } = start(...argv);
    const exitCode = await ended;
    if (exitCode !== 0) throw new Error(`factorify ${argv.join(" ")} ended with ${exitCode}:\n${output.stdout}${output.stderr}`);
    return output.stdout;
  };
  const head = () => git(folder, "rev-parse", "HEAD");
  const hold = join(state, "hold");
  return { ...remote, folder, home, state, port, start, factorify, head, hold };
};

const version = (commit: string) => `1.4.0+${commit.slice(0, 7)}`;

describe("a machine", () => {
  it("is installed, updated, taken back and cleared with one command each", async () => {
    const { first, publish, home, state, port, factorify, head } = await setup();
    /** The versions that the control plane and the worker have, as a command says in the end. */
    const running = (text: string) => [/^Factorify (\S+) at /m.exec(text)?.[1], /^ {2}worker-\S+ \(\S+\) {2}online {2}(\S+) /m.exec(text)?.[1]];
    expect(await factorify("install", "control-plane")).toContain(`\nFactorify ${version(first)} at http://127.0.0.1:${port}. The workbench's page is built.\n`);
    expect(running(await factorify("install", "worker"))).toEqual([version(first), version(first)]);

    const newest = publish("second", { "a.ts": "2" });
    const updated = await factorify("update");
    expect(updated).toContain(`From ${version(first)} to ${version(newest)}: 1 commit from origin/main.\n`);
    expect(updated).toMatch(/^Copied the database to .+\.db$/m);
    expect(running(updated)).toEqual([version(newest), version(newest)]);
    expect(running(await factorify("update", "--to", first.slice(0, 12)))).toEqual([version(first), version(first)]);
    expect(head()).toBe(first);

    const files = () => readdirSync(home, { recursive: true, withFileTypes: true }).flatMap((entry) => (entry.isFile() ? [entry.name] : []));
    const serviceFiles = () => files().filter((name) => name.endsWith(".plist") || name.endsWith(".service"));
    expect([serviceFiles().length, statSync(join(home, ".config/factorify/worker.env")).mode & 0o777]).toEqual([2, 0o600]);
    await factorify("uninstall", "worker");
    await factorify("uninstall", "control-plane");
    expect([serviceFiles(), readdirSync(state).filter((name) => name.endsWith(".pid"))]).toEqual([[], []]);
    expect(files()).toEqual(expect.arrayContaining(["worker.env", "control-plane.env", "factorify.db"]));
  }, 120_000);

  it("is put back when an update is stopped, and updated to the end when only its terminal is gone", async () => {
    const { first, publish, folder, start, factorify, head, hold, port } = await setup();
    await factorify("install", "control-plane");
    const newest = publish("second", { "a.ts": "2" });
    writeFileSync(hold, "");
    const stopped = start("update");
    await vi.waitFor(() => expect(stopped.output.stdout).toContain("Installing the packages\n"), 30_000);
    expect(head()).toBe(newest);
    stopped.child.kill("SIGINT");
    await vi.waitFor(() => expect(stopped.output.stdout).toContain(`Putting the checkout back to ${version(first)}\n`), 10_000);
    rmSync(hold);
    expect([await stopped.ended, stopped.output.stderr, head()]).toEqual([130, "", first]);
    expect(stopped.output.stdout.trimEnd().split("\n").at(-1)).toBe("Everything is as it was, and nothing was restarted.");

    writeFileSync(hold, "");
    const left = start("update");
    await vi.waitFor(() => expect(left.output.stdout).toContain("Installing the packages\n"), 30_000);
    left.child.stdout.destroy();
    left.child.stderr.destroy();
    left.child.kill("SIGHUP");
    rmSync(hold);
    const exitCode = await new Promise((resolve) => left.child.once("exit", resolve));
    expect([exitCode, head(), existsSync(join(folder, ".factorify/updating"))]).toEqual([0, newest, false]);
    expect(await (await fetch(`http://127.0.0.1:${port}/health`)).text()).toContain(version(newest));
  }, 120_000);
});
