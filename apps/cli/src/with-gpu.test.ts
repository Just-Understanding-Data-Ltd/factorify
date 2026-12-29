/** `factorify with-gpu` with real commands, and where signals and nesting matter as a process of its own. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { guardsOf, isAlive, tempDir } from "@factorify/testing/testing";
import { Effect, Queue } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFactorifyCli } from "./factorify-cli";
import { runWithGpu } from "./with-gpu";

const CLI = fileURLToPath(new URL("./factorify-cli.ts", import.meta.url));
const TSX = ["--import", "tsx", CLI, "with-gpu"];

let machine = "";
const strays: Array<number> = [];
beforeEach(() => {
  machine = join(tempDir(), "machine");
  vi.stubEnv("FACTORIFY_MACHINE_DIR", machine);
});
afterEach(() => {
  vi.useRealTimers();
  for (const pid of strays.splice(0)) if (isAlive(pid)) process.kill(pid, "SIGKILL");
});

const sh = (script: string) => ["--", "/bin/sh", "-c", script] as const;
const until = (check: () => void) => vi.waitFor(check, { timeout: 15_000, interval: 10 });

/** A file that commands write to, line by line. */
const makeLog = () => {
  const file = join(tempDir(), "log");
  const lines = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
  /** The process ids that were written down. */
  const pids = () => lines().filter((line) => /^\d+$/.test(line)).map(Number);
  return { file, lines, pids };
};

/** JavaScript that adds the value of an expression to the file, as a line. */
const adds = (file: string, value: string) => `require("node:fs").appendFileSync(${JSON.stringify(file)}, ${value} + "\\n")`;

/** The command inside this process, where the test sends the signals. What is told to end has ten seconds, unless `graceMs` says otherwise. */
const runHere = (args: ReadonlyArray<string>, grace: { readonly graceMs?: number } = {}) => {
  const said: Array<string> = [];
  const signals = Effect.runSync(Queue.unbounded<NodeJS.Signals>());
  const ended = runWithGpu(args, { tell: (line) => said.push(line), signals: Effect.succeed(signals), ...grace });
  return { said, ended, send: (signal: NodeJS.Signals) => void Queue.offerUnsafe(signals, signal) };
};
const withGpu = (...args: ReadonlyArray<string>) => runHere(args, { graceMs: 300 });

/** The command as a shell starts it. */
const spawnWithGpu = (...args: ReadonlyArray<string>) => {
  const child = spawn(process.execPath, [...TSX, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  strays.push(child.pid ?? 0);
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const ended = new Promise<{ readonly code: number | null; readonly output: string }>((resolve) => child.once("close", (code) => resolve({ code, output })));
  return { child, ended };
};

describe("a command that is run with the GPU", () => {
  // @spec INV-WF-103
  it("gives its exit code, or what a shell would say of the signal that ended it", async () => {
    expect(await runFactorifyCli(["with-gpu", ...sh("exit 7")])).toEqual({ exitCode: 7, stdout: "", stderr: "" });
    expect(await runFactorifyCli(["with-gpu", "--memory", "2.5gb", ...sh("kill -TERM $$")])).toMatchObject({ exitCode: 143 });
    expect(readdirSync(machine)).toEqual([]);
  });

  it("is named when it cannot be started", async () => {
    const file = join(tempDir(), "no-program");
    writeFileSync(file, "");
    expect(await withGpu("--", "no-such-program").ended).toEqual({ exitCode: 127, stdout: "", stderr: "There is no program no-such-program\n" });
    expect(await withGpu("--", file).ended).toEqual({ exitCode: 126, stdout: "", stderr: `Could not run ${file}: spawn ${file} EACCES\n` });
    expect(await withGpu("--", "").ended).toMatchObject({ exitCode: 126 });
  });

  // @spec INV-WF-103
  it("waits for its turn, says so, and leaves the GPU to the next when it ends", async () => {
    const { file, lines } = makeLog();
    const go = join(tempDir(), "go");
    const first = withGpu(...sh(`echo first >> ${file}; while [ ! -e ${go} ]; do sleep 0.02; done; echo done >> ${file}`));
    await until(() => expect(lines()).toEqual(["first"]));
    const second = withGpu("--memory=4gb", ...sh(`echo second >> ${file}`));
    await until(() => expect(second.said).toEqual(["factorify with-gpu: waiting for this machine's GPU"]));
    writeFileSync(go, "");
    expect(await Promise.all([first.ended, second.ended])).toMatchObject([{ exitCode: 0 }, { exitCode: 0 }]);
    expect(lines()).toEqual(["first", "done", "second"]);
    expect(first.said).toEqual([]);
  });

  // @spec INV-WF-099, INV-WF-103
  it("counts in the queue it names, or as heavy work, for every worker of the machine", async () => {
    const { file, lines } = makeLog();
    const show = sh(`cat ${machine}/*.json >> ${file}; echo >> ${file}`);
    await withGpu(...show).ended;
    await withGpu("--queue", "film", "--memory", "4gb", ...show).ended;
    expect(lines()).toMatchObject([
      expect.stringContaining('[{"name":"gpu:heavy","slots":1,"resource":"gpu"}]'),
      expect.stringContaining('[{"name":"film","slots":1,"resource":"gpu","memoryGb":4}]'),
    ]);
  });

  // @spec INV-WF-103
  it("starts at once inside another, which has the GPU already", async () => {
    const { file, lines } = makeLog();
    const nested = `"${process.execPath}" ${TSX.join(" ")} -- /bin/sh -c 'echo inside >> ${file}; exit 5'`;
    expect(await withGpu(...sh(`${nested}; echo "it ended with $?" >> ${file}`)).ended).toMatchObject({ exitCode: 0 });
    expect(lines()).toEqual(["inside", "it ended with 5"]);
  }, 20_000);
});

describe("stopping it", () => {
  // @spec INV-WF-103
  it("passes the signal on to everything the command started, and lets it end in its own way", async () => {
    const { file, lines, pids } = makeLog();
    // Not a shell, which can miss a signal that comes just before it waits.
    const command = `process.on("SIGTERM", () => { ${adds(file, '"told"')}; process.exit(3); }); ${adds(file, 'require("node:child_process").spawn("sleep", ["60"]).pid')}`;
    const { child, ended } = spawnWithGpu("--", process.execPath, "-e", command);
    await until(() => expect(pids()).toHaveLength(1));
    child.kill("SIGTERM");
    expect(await ended).toEqual({ code: 3, output: "" });
    expect(lines()).toContain("told");
    expect(pids().filter(isAlive)).toEqual([]);
    expect(readdirSync(machine)).toEqual([]);
  }, 20_000);

  // A program may save its work at the first Ctrl-C and drop it at the second, and tsx passes on the one the terminal sent as well.
  it("passes on once what a wrapper sends again at once, and each signal of its own", async () => {
    const { file, lines } = makeLog();
    const command = `let told = 0; process.on("SIGINT", () => { ${adds(file, '"told"')}; if ((told += 1) === 2) process.exit(5); }); setInterval(() => {}, 1000); ${adds(file, '"up"')}`;
    const { child, ended } = spawnWithGpu("--", process.execPath, "-e", command);
    await until(() => expect(lines()).toEqual(["up"]));
    child.kill("SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 30));
    child.kill("SIGINT");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(lines()).toEqual(["up", "told"]);
    child.kill("SIGINT");
    expect(await ended).toEqual({ code: 5, output: "" });
    expect(lines()).toEqual(["up", "told", "told"]);
  }, 20_000);

  // A program may save its work at the first signal and drop it at the second.
  // @spec INV-WF-103
  it("tells a program that a script runs once to end, though the script itself is gone at the signal", async () => {
    const { file, lines } = makeLog();
    const program = `process.on("SIGTERM", () => { ${adds(file, '"told"')}; setTimeout(() => process.exit(0), 300); }); setInterval(() => {}, 1000); ${adds(file, '"up"')}`;
    const { ended, send } = runHere(sh(`"${process.execPath}" -e '${program}'; true`));
    await until(() => expect(lines()).toEqual(["up"]));
    send("SIGTERM");
    expect(await ended).toMatchObject({ exitCode: 143 });
    expect(lines()).toEqual(["up", "told"]);
  });

  // Its command has a session of its own and works on, but with-gpu would be taken for gone, and the GPU given to the next beside it.
  // @spec INV-WF-103
  it("is not what Ctrl-Z does, since its command would not hear of it", async () => {
    const { file, pids } = makeLog();
    // The system heeds it only for the job of a shell.
    const shell = spawn("bash", ["-c", `set -m; "$@" & echo $! >> ${file}; wait`, "bash", process.execPath, ...TSX, ...sh(`echo $$ >> ${file}; exec sleep 60`)], { stdio: "ignore" });
    const ended = new Promise((resolve) => shell.once("close", resolve));
    await until(() => expect(pids()).toHaveLength(2));
    strays.push(...pids());
    const [withGpuPid = 0] = pids();
    process.kill(withGpuPid, "SIGTSTP");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(spawnSync("ps", ["-o", "stat=", "-p", String(withGpuPid)], { encoding: "utf8" }).stdout.trim()).toMatch(/^[^T]+$/);
    process.kill(withGpuPid, "SIGTERM");
    await ended;
    expect(pids().filter(isAlive)).toEqual([]);
  }, 20_000);

  // @spec INV-WF-103
  it("is not needed for what a command leaves behind when it ends by itself, which is asked to end at once", async () => {
    const { file, pids } = makeLog();
    const beganMs = Date.now();
    expect(await runHere(sh(`echo $$ >> ${file}; sleep 60 & echo $! >> ${file}; exit 4`)).ended).toMatchObject({ exitCode: 4 });
    expect(Date.now() - beganMs).toBeLessThan(5_000);
    expect(pids()).toHaveLength(2);
    expect(pids().filter(isAlive)).toEqual([]);
    // The system may give that number to another program.
    await until(() => expect(pids().flatMap(guardsOf)).toEqual([]));
  });

  // Its command went on beside whatever was given the GPU next.
  // @spec INV-WF-103
  it("is not needed either when with-gpu is killed outright", async () => {
    const { file, pids } = makeLog();
    const { child, ended } = spawnWithGpu(...sh(`echo $$ >> ${file}; sleep 60 & echo $! >> ${file}; wait`));
    await until(() => expect(pids()).toHaveLength(2));
    strays.push(...pids());
    // The guard is started just after the command, which may have written this much before it is there.
    await until(() => expect(pids().flatMap(guardsOf)).toHaveLength(1));
    child.kill("SIGKILL");
    await until(() => expect(pids().filter(isAlive)).toEqual([]));
    expect(await ended).toEqual({ code: null, output: "" });
  }, 20_000);

  // A shell's background jobs ignore the signal of Ctrl-C.
  // @spec INV-WF-103
  it("ends what the command left behind", async () => {
    const { file, pids } = makeLog();
    const { child, ended } = spawnWithGpu(...sh(`sleep 60 & echo $! >> ${file}; sleep 60; true`));
    await until(() => expect(pids()).toHaveLength(1));
    child.kill("SIGINT");
    expect(await ended).toEqual({ code: 130, output: "" });
    expect(pids().filter(isAlive)).toEqual([]);
  }, 20_000);

  // @spec INV-WF-103
  it("kills what does not end in time, and keeps the GPU until then", async () => {
    const { file, pids } = makeLog();
    const { ended, send } = withGpu(...sh(`trap '' TERM; sleep 60 & echo $! >> ${file}; wait; sleep 60`));
    await until(() => expect(pids()).toHaveLength(1));
    const askedAtMs = Date.now();
    send("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([pids().filter(isAlive).length, readdirSync(machine).length]).toEqual([1, 1]);
    expect(await ended).toMatchObject({ exitCode: 137 });
    expect(Date.now() - askedAtMs).toBeGreaterThanOrEqual(300);
    expect([pids().filter(isAlive), readdirSync(machine)]).toEqual([[], []]);
  });

  // @spec INV-WF-103
  it.each([
    ["ten seconds", undefined, 10],
    ["four inside a step or another with-gpu, by which it is killed itself after five or ten", "1", 4],
  ])("gives it %s", async (_, holdsGpu, seconds) => {
    vi.stubEnv("FACTORIFY_HOLDS_GPU", holdsGpu);
    const { file, pids } = makeLog();
    const { ended, send } = runHere(sh(`echo $$ >> ${file}; trap '' TERM; sleep 60 & echo $! >> ${file}; wait; sleep 60`));
    await until(() => expect(pids()).toHaveLength(2));
    // Killed outright, with-gpu leaves that to a guard, which looks five times a second.
    const guards = guardsOf(pids()[0] ?? 0).map((pid) => spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
    expect(guards).toEqual([expect.stringMatching(new RegExp(` ${seconds * 5}$`))]);
    const soon = () => new Promise((resolve) => setTimeout(resolve, 200));
    vi.useFakeTimers({ toFake: ["Date"] });
    send("SIGTERM");
    await soon();
    vi.setSystemTime(Date.now() + seconds * 1_000 - 1);
    await soon();
    expect(pids().filter(isAlive)).toHaveLength(2);
    vi.setSystemTime(Date.now() + 1);
    expect(await ended).toMatchObject({ exitCode: 137 });
    expect(pids().filter(isAlive)).toEqual([]);
  });

  it("while it waits, starts nothing", async () => {
    const { file, lines, pids } = makeLog();
    const first = withGpu(...sh(`echo $$ >> ${file}; sleep 60`));
    await until(() => expect(pids()).toHaveLength(1));
    const second = withGpu(...sh(`echo second >> ${file}`));
    await until(() => expect(second.said).toHaveLength(1));
    second.send("SIGINT");
    expect(await second.ended).toMatchObject({ exitCode: 130 });
    first.send("SIGTERM");
    expect(await first.ended).toMatchObject({ exitCode: 143 });
    expect(lines()).toHaveLength(1);
  });
});

describe("a command line that is wrong", () => {
  it.each([
    ["no command", ["--memory", "20gb"]],
    ["nothing after --", ["--"]],
    ["a command without --", ["python", "train.py"]],
    ["a size without its unit", ["--memory", "20", "--", "true"]],
    ["no size", ["--memory", "0gb", "--", "true"]],
    ["a name that no queue can have", ["--queue", "film=2", "--", "true"]],
    ["an option it does not have", ["--slots", "2", "--", "true"]],
  ])("is refused for %s, and says how to write it", async (_, args) => {
    const { exitCode, stderr } = await runFactorifyCli(["with-gpu", ...args]);
    expect(exitCode).toBe(2);
    expect(stderr).toContain("Usage: factorify with-gpu [--queue <name>] [--memory <size>] -- <command> [args...]");
  });

  it("is explained on request, but not when the command is asked", async () => {
    const { exitCode, stdout } = await runFactorifyCli(["with-gpu", "--help"]);
    expect([exitCode, stdout.split("\n")[0]]).toEqual([0, "Usage: factorify with-gpu [--queue <name>] [--memory <size>] -- <command> [args...]"]);
    expect(await runFactorifyCli(["with-gpu", "--", "/bin/test", "--help"])).toMatchObject({ exitCode: 0, stdout: "" });
  });
});
