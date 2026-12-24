/** The processes here are real ones, started by the test, so this also holds for the machine it runs on. */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tempDir, writeFiles } from "@factorify/testing/testing";
import { afterEach, expect, it, vi } from "vitest";
import { runProgram } from "./machine";
import { codeOf } from "./processes";
import { attempt, makeMachine, said } from "./testing";

const stopping: Array<() => void> = [];
afterEach(() => {
  for (const stop of stopping.splice(0)) stop();
});

const WAITS = "setInterval(() => undefined, 1000);\n";

/** A checkout whose programs only wait, and a way to start a script in it as a service manager would. */
const setup = () => {
  const checkout = tempDir();
  writeFiles(checkout, { "apps/cli/src/factorify-cli.ts": WAITS, "apps/control-plane/src/index.ts": WAITS, "other.ts": WAITS });
  const { machine } = makeMachine({ checkout, platform: process.platform, run: runProgram });
  const start = (script: string, env: Record<string, string> = {}, cwd = checkout): number => {
    const child = spawn("/bin/sh", ["-c", script], { cwd, env: { PATH: process.env["PATH"], ...env }, stdio: "ignore", detached: true });
    stopping.push(() => process.kill(-(child.pid ?? 0), "SIGKILL"));
    return child.pid ?? 0;
  };
  return { checkout, machine, start };
};

it("finds the worker below a script, with the folder and the settings it was started with", async () => {
  const { checkout, machine, start } = setup();
  writeFiles(checkout, { "films.env": 'FACTORIFY_URL=http://127.0.0.1:1\nFACTORIFY_QUEUES="agent=2"\nFACTORIFY_WORKER_NAME=Other\n' });
  const pid = start('node --env-file=films.env apps/cli/src/factorify-cli.ts worker start --name "Film worker" --verticals ../films --url http://127.0.0.1:2; true', {
    FACTORIFY_QUEUES: "agent=3 x",
    FACTORIFY_HOST_SLUG: "",
  });
  await vi.waitFor(async () => {
    const code = await attempt(codeOf(machine, pid));
    expect(code).toMatchObject({ role: "worker", folder: checkout });
    // What it was told on its command line counts most, then its environment, and then the file.
    expect(code).toMatchObject({
      settings: { FACTORIFY_URL: "http://127.0.0.1:2", FACTORIFY_WORKER_NAME: "Film worker", FACTORIFY_QUEUES: "agent=3 x", FACTORIFY_HOST_SLUG: "", FACTORIFY_VERTICALS_DIR: join(checkout, "../films") },
    });
  }, 10_000);
});

it("finds a control plane by the whole path of its code, wherever it was started", async () => {
  const { checkout, machine, start } = setup();
  const elsewhere = tempDir();
  const pid = start(`exec node ${join(checkout, "apps/control-plane/src/index.ts")}`, { FACTORIFY_PORT: "4999", FACTORIFY_VERTICALS_DIR: "work" }, elsewhere);
  await vi.waitFor(async () => {
    expect(await attempt(codeOf(machine, pid))).toMatchObject({ role: "control-plane", folder: checkout, settings: { FACTORIFY_PORT: "4999", FACTORIFY_VERTICALS_DIR: join(elsewhere, "work") } });
  }, 10_000);
});

it("knows nothing of any other program, or of one that has ended", async () => {
  const { machine, start } = setup();
  const pid = start("exec node other.ts --note 'worker start'");
  expect(await attempt(codeOf(machine, pid))).toBeUndefined();
  expect(await attempt(codeOf(machine, 2 ** 30))).toBeUndefined();
});

it("reads the environment on Linux from /proc, of the worker itself and not of one that its agent started", async () => {
  const ps = [
    "   10     1 /bin/sh /home/user/start.sh",
    "   11    10 sh -c tsx apps/cli/src/factorify-cli.ts worker start",
    "   12    11 node --import tsx apps/cli/src/factorify-cli.ts worker start",
    "   13    12 claude --print",
    "   14    13 node /home/user/other/apps/cli/src/factorify-cli.ts worker start",
    "   15     1 node apps/control-plane/src/index.ts",
  ];
  const { machine, ran } = makeMachine(
    { checkout: "/opt/factorify", platform: "linux" },
    { ps: () => said(ps.join("\n")), cat: () => said("A=1\0FACTORIFY_WORKER_NAME=Film worker\0"), readlink: () => said("/opt/factorify") },
  );
  expect(await attempt(codeOf(machine, 10))).toEqual({ role: "worker", folder: "/opt/factorify", settings: { A: "1", FACTORIFY_WORKER_NAME: "Film worker" } });
  expect(ran).toEqual(["ps -Aww -o pid= -o ppid= -o command=", "cat /proc/12/environ", "readlink /proc/12/cwd"]);
});
