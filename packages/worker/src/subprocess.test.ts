import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runProcess } from "./subprocess";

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

  // An abort is also an interruption. A second SIGTERM reached whatever the first one had made the program
  // start, so a script's own clean-up was killed half way.
  it("asks a program to stop once, however many ways it is told to", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factorify-process-"));
    dirs.push(dir);
    const program = `const fs=require("fs");let n=0;process.on("SIGTERM",()=>{n+=1;setTimeout(()=>{fs.writeFileSync("asked",String(n));process.exit(0)},200)});fs.writeFileSync("up","");setInterval(()=>{},1000)`;
    const abort = new AbortController();
    const running = Effect.runFork(
      runProcess({
        process: { bin: process.execPath, args: ["-e", program], env: {} },
        cwd: dir,
        timeoutMs: 20_000,
        signal: abort.signal,
        onStdout: () => undefined,
      }),
    );
    await vi.waitFor(() => expect(existsSync(join(dir, "up"))).toBe(true), { timeout: 4_000 });
    abort.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await Effect.runPromise(Fiber.interrupt(running));
    expect(readFileSync(join(dir, "asked"), "utf8")).toBe("1");
  });
});
