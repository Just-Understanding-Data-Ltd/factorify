import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quickCommand, runProcess } from "./process";

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("runProcess", () => {
  // Interrupting answered at once, so a run's next attempt could start beside the program it replaced.
  it("ends an interruption only once the program has gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-process-"));
    dirs.push(dir);
    const program = `const fs=require("fs");process.on("SIGTERM",()=>setTimeout(()=>{fs.writeFileSync("gone","");process.exit(0)},200));fs.writeFileSync("up","");setInterval(()=>{},1000)`;
    const running = Effect.runFork(
      runProcess({
        process: { bin: process.execPath, args: ["-e", program], env: {} },
        cwd: dir,
        timeoutMs: 20_000,
        signal: undefined,
        onStdout: () => undefined,
      }),
    );
    await vi.waitFor(() => expect(existsSync(join(dir, "up"))).toBe(true), { timeout: 4_000 });
    await Effect.runPromise(Fiber.interrupt(running));
    expect(existsSync(join(dir, "gone"))).toBe(true);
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
  const isAlive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-quick-"));
    dirs.push(dir);
    return dir;
  };

  // A sign-in check that hung was left running for every worker that stopped during it.
  it("stops the program, and what it started, with whoever asked", async () => {
    const dir = folder();
    const asking = Effect.runFork(quickCommand(process.execPath, ["-e", hanging(dir)], {}, 60_000));
    const pid = await started(dir);
    await Effect.runPromise(Fiber.interrupt(asking));
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 2_000 });
  });

  it("answers 1 when the program takes too long, and leaves nothing running", async () => {
    const dir = folder();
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
