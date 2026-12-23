import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
import { isAlive, tempDir } from "@factorify/testing/testing";
import { describe, expect, it, vi } from "vitest";
import { quickCommand, runProcess } from "./process";

// The real grace is five seconds, which one of these tests waits for in full.
vi.mock("./stop", async (original) => ({ ...(await original<typeof import("./stop")>()), AGENT_KILL_GRACE_MS: 1_500 }));

/** Start a program of this JavaScript, and answer once it has written the file `up`. */
const started = async (dir: string, program: string, signal?: AbortSignal) => {
  const running = Effect.runFork(
    runProcess({ process: { bin: process.execPath, args: ["-e", program], env: {} }, cwd: dir, timeoutMs: 20_000, signal, onStdout: () => undefined }),
  );
  await vi.waitFor(() => expect(existsSync(join(dir, "up"))).toBe(true), { timeout: 4_000 });
  return running;
};

describe("runProcess", () => {
  // @spec INV-DISPATCH-015
  it("never starts a program once its signal has fired", async () => {
    const dir = tempDir();
    const args = ["-e", `require("fs").writeFileSync("up","")`];
    const end = await Effect.runPromise(runProcess({ process: { bin: process.execPath, args, env: {} }, cwd: dir, signal: AbortSignal.abort(), onStdout: () => undefined }));
    expect(end).toBeNull();
    expect(existsSync(join(dir, "up"))).toBe(false);
  });

  // @spec INV-DISPATCH-015
  it("ends a running program when its signal fires, with nobody interrupting it", async () => {
    const abort = new AbortController();
    const running = await started(tempDir(), `require("fs").writeFileSync("up","");setInterval(()=>{},1000)`, abort.signal);
    abort.abort();
    expect(await Effect.runPromise(Fiber.join(running))).toMatchObject({ exitCode: 143, timedOut: false });
  });

  // Interrupting answered at once, so a run's next attempt could start beside the program it replaced.
  it("ends an interruption only once the program has gone", async () => {
    const dir = tempDir();
    const program = `const fs=require("fs");process.on("SIGTERM",()=>setTimeout(()=>{fs.writeFileSync("gone","");process.exit(0)},200));fs.writeFileSync("up","");setInterval(()=>{},1000)`;
    const running = await started(dir, program);
    await Effect.runPromise(Fiber.interrupt(running));
    expect(existsSync(join(dir, "gone"))).toBe(true);
  });

  // An abort is also an interruption. A second SIGTERM reached whatever the first one had made the program
  // start, so a script's own clean-up was killed half way.
  it("asks a program to stop once, however many ways it is told to", async () => {
    const dir = tempDir();
    const program = `const fs=require("fs");let n=0;process.on("SIGTERM",()=>{n+=1;setTimeout(()=>{fs.writeFileSync("asked",String(n));process.exit(0)},200)});fs.writeFileSync("up","");setInterval(()=>{},1000)`;
    const abort = new AbortController();
    const running = await started(dir, program, abort.signal);
    abort.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await Effect.runPromise(Fiber.interrupt(running));
    expect(readFileSync(join(dir, "asked"), "utf8")).toBe("1");
  });
});

it("passes on all that a program says on stderr, and answers with the end of it", async () => {
  const program = `process.stderr.write("first ");process.stderr.write("é".repeat(20_000));process.stderr.write(" last")`;
  let said = "";
  const end = await Effect.runPromise(
    runProcess({ process: { bin: process.execPath, args: ["-e", program], env: {} }, cwd: tmpdir(), onStdout: () => undefined, onStderr: (text) => (said += text) }),
  );
  expect(said).toBe(`first ${"é".repeat(20_000)} last`);
  expect(end?.stderr).toMatch(/^é+ last$/);
});

describe("a program that is killed", () => {
  // It was reported as exit 1, so the system killing a program to get memory back looked like any other failure.
  it("answers 128 and the signal, as a shell does", async () => {
    const killedBy = (signal: string) =>
      Effect.runPromise(
        runProcess({ process: { bin: process.execPath, args: ["-e", `process.kill(process.pid,"${signal}")`], env: {} }, cwd: tmpdir(), onStdout: () => undefined }),
      );
    expect(await killedBy("SIGKILL")).toMatchObject({ exitCode: 137, timedOut: false });
    expect(await killedBy("SIGTERM")).toMatchObject({ exitCode: 143, timedOut: false });
  });
});

describe("the guard of a program", () => {
  /** What guards the group with this number. */
  const guardsOf = (group: string) => spawnSync("pgrep", ["-f", ` sh ${group.trim()} [0-9]+$`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);

  // Left behind, it would end whatever program gets that number later.
  // @spec INV-DISPATCH-084
  it.each([
    ["ends", "setTimeout(()=>{},1500)", 0],
    ["is stopped and holds on", `process.on("SIGTERM",()=>{});setInterval(()=>{},1000)`, 137],
  ])("is there while it runs, and not once it %s", async (_, program, exitCode) => {
    let stdout = "";
    const running = Effect.runPromise(
      runProcess({ process: { bin: process.execPath, args: ["-e", `console.log(process.pid);${program}`], env: {} }, cwd: tmpdir(), timeoutMs: 5_000, onStdout: (text) => (stdout += text) }),
    );
    await vi.waitFor(() => expect(stdout).toMatch(/^\d+\n$/), { timeout: 4_000, interval: 10 });
    expect(guardsOf(stdout)).toHaveLength(1);
    expect(await running).toMatchObject({ exitCode });
    await vi.waitFor(() => expect(guardsOf(stdout)).toEqual([]));
  }, 15_000);
});

describe("a program that leaves a helper behind", () => {
  // The helper holds the program's output open, so the answer that was already there waited for the turn's time to run out.
  it("has ended when it ends itself, and the helper goes with it", async () => {
    const helper = `process.on("SIGTERM",()=>{});console.log(process.pid);setInterval(()=>{},1000)`;
    const program = `require("child_process").spawn(process.execPath,["-e",${JSON.stringify(helper)}],{stdio:"inherit"}).unref();setTimeout(()=>process.exit(3),300)`;
    let stdout = "";
    const began = Date.now();
    const end = await Effect.runPromise(
      runProcess({ process: { bin: process.execPath, args: ["-e", program], env: {} }, cwd: tmpdir(), timeoutMs: 15_000, onStdout: (text) => (stdout += text) }),
    );
    expect(end).toMatchObject({ exitCode: 3, timedOut: false });
    expect(Date.now() - began).toBeLessThan(12_000);
    await vi.waitFor(() => expect(isAlive(Number(stdout))).toBe(false));
  }, 20_000);
});

describe("a program that leaves a helper behind that holds nothing of it", () => {
  // Nothing told of it, so it ran on for good.
  it("takes the helper with it", async () => {
    const program = `const helper=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});helper.unref();console.log(helper.pid)`;
    let stdout = "";
    const end = await Effect.runPromise(runProcess({ process: { bin: process.execPath, args: ["-e", program], env: {} }, cwd: tmpdir(), onStdout: (text) => (stdout += text) }));
    expect(end).toMatchObject({ exitCode: 0 });
    expect(Number(stdout)).toBeGreaterThan(0);
    await vi.waitFor(() => expect(isAlive(Number(stdout))).toBe(false));
  });
});

describe("quickCommand", () => {
  /** A program that hangs, started by another as a wrapper script does. */
  const hanging = (dir: string) => {
    const inner = `require("fs").writeFileSync(${JSON.stringify(join(dir, "pid"))},String(process.pid));setInterval(()=>{},1000)`;
    return `require("child_process").spawn(process.execPath,["-e",${JSON.stringify(inner)}],{stdio:"inherit"});setInterval(()=>{},1000)`;
  };
  const started = (dir: string) =>
    vi.waitFor(() => {
      const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
      expect(pid).toBeGreaterThan(0);
      return pid;
    }, { timeout: 4_000 });

  // A sign-in check that hung was left running for every worker that stopped during it.
  it("stops the program, and what it started, with whoever asked", async () => {
    const dir = tempDir();
    const asking = Effect.runFork(quickCommand(process.execPath, ["-e", hanging(dir)], {}, 60_000));
    const pid = await started(dir);
    await Effect.runPromise(Fiber.interrupt(asking));
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 2_000 });
  });

  it("answers 1 when the program takes too long, and leaves nothing running", async () => {
    const dir = tempDir();
    const answer = await Effect.runPromise(quickCommand(process.execPath, ["-e", hanging(dir)], {}, 1_500));
    expect(answer.code).toBe(1);
    const pid = await started(dir);
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 2_000 });
  });

  it("answers what a program printed, and 1 for a program that is not there", async () => {
    expect(await Effect.runPromise(quickCommand(process.execPath, ["-e", 'console.log("hi");process.exitCode=3'], {}))).toEqual({ code: 3, stdout: "hi\n" });
    expect(await Effect.runPromise(quickCommand("/no/such/program", [], {}))).toEqual({ code: 1, stdout: "" });
  });
});
