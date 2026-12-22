import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
});
