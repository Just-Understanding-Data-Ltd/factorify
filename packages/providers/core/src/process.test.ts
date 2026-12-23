import { ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Fiber } from "effect";
import { guardsOf, isAlive, tempDir } from "@factorify/testing/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startGuard } from "./guard";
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

  // The script is gone at the first signal and holds nothing any more, so its program was killed in the same moment.
  // @spec INV-DISPATCH-087
  it("gives what a script started the time it takes to end, also when its output goes to a file", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "work.cjs"), `const fs=require("fs");process.on("SIGTERM",()=>setTimeout(()=>{fs.writeFileSync("saved","");process.exit(0)},400));fs.writeFileSync("up","");setInterval(()=>{},1000)`);
    const running = Effect.runFork(
      runProcess({ process: { bin: "/bin/sh", args: ["-c", `"${process.execPath}" work.cjs > log 2>&1; true`], env: {} }, cwd: dir, onStdout: () => undefined }),
    );
    await vi.waitFor(() => expect(existsSync(join(dir, "up"))).toBe(true), { timeout: 4_000 });
    await Effect.runPromise(Fiber.interrupt(running));
    expect(existsSync(join(dir, "saved"))).toBe(true);
  });
});

describe("a program that cannot be signalled", () => {
  afterEach(() => vi.restoreAllMocks());

  // Each refusal was taken for a program that had not started, and led to another signal until the stack was full. That ended the worker.
  // @spec INV-DISPATCH-087
  it("is waited for, past its time limit too, as when sudo runs it", async () => {
    const refused = () => new Error("kill EPERM");
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw refused();
    });
    vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess, signal) {
      // The guard beside it is ours to end.
      if (this.pid !== undefined && this.spawnfile !== process.execPath) return kill(this.pid, signal);
      this.emit("error", refused());
      return false;
    });
    const end = await Effect.runPromise(
      runProcess({ process: { bin: process.execPath, args: ["-e", "setTimeout(()=>process.exit(4),900)"], env: {} }, cwd: tmpdir(), timeoutMs: 200, onStdout: () => undefined }),
    );
    expect(end).toMatchObject({ exitCode: 4, timedOut: true });
  });
});

// Node answers with a child that has neither a number nor streams then, and says why a moment later.
it("says why a program did not start when this process may open no more files", () => {
  const file = join(tempDir(), "full.mts");
  const own = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));
  writeFileSync(
    file,
    `import { openSync, closeSync } from "node:fs";
     import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
     import { runProcess } from ${own("./process.ts")};
     const run = () => Effect.runPromise(runProcess({ process: { bin: "/bin/echo", args: ["hi"], env: {} }, cwd: "/", onStdout: () => undefined }));
     await run();
     const held: Array<number> = [];
     try { for (;;) held.push(openSync("/dev/null", "r")); } catch {}
     const end = await run();
     await new Promise((resolve) => setTimeout(resolve, 100));
     held.forEach((fd) => closeSync(fd));
     console.log(JSON.stringify(end));`,
  );
  const { stdout } = spawnSync("/bin/sh", ["-c", `ulimit -n 128 && exec "${process.execPath}" --import tsx ${file}`], { encoding: "utf8" });
  expect(stdout).toBe('{"exitCode":null,"timedOut":false,"stderr":"spawn /bin/echo EMFILE"}\n');
}, 20_000);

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
    expect(guardsOf(Number(stdout))).toHaveLength(1);
    expect(await running).toMatchObject({ exitCode });
    await vi.waitFor(() => expect(guardsOf(Number(stdout))).toEqual([]));
  }, 15_000);

  // @spec INV-DISPATCH-084
  it("asks the program to end before it uses force, once whoever started both is gone", async () => {
    const program = spawn(process.execPath, ["-e", `process.on("SIGTERM",()=>process.exit(3));setInterval(()=>{},1000);console.log("up")`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => program.stdout.once("data", resolve));
    // All that a killed worker leaves of the guard is an input that closes.
    startGuard(program, 5_000).stdin?.end();
    await vi.waitFor(() => expect([program.exitCode, program.signalCode]).toEqual([3, null]), { timeout: 4_000 });
  });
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

describe("a program that leaves a helper behind in a session of its own", () => {
  // Out of reach of every signal, a server that a script had started kept the step under way for as long as it ran, past any time limit.
  // @spec INV-DISPATCH-087
  it("has ended when it ends itself, whoever holds its output and whatever is left of its time", async () => {
    const program = `const helper=require("child_process").spawn("/bin/sleep",["30"],{stdio:"inherit",detached:true});helper.unref();console.log(helper.pid);setTimeout(()=>process.exit(3),200)`;
    let stdout = "";
    const end = await Effect.runPromise(
      runProcess({ process: { bin: process.execPath, args: ["-e", program], env: {} }, cwd: tmpdir(), timeoutMs: 1_000, onStdout: (text) => (stdout += text) }),
    );
    process.kill(Number(stdout), "SIGKILL");
    expect(end).toMatchObject({ exitCode: 3, timedOut: false });
  });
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
    const program = 'console.log("hi");console.error("no");process.exitCode=3';
    expect(await Effect.runPromise(quickCommand(process.execPath, ["-e", program], {}))).toEqual({ code: 3, stdout: "hi\n", stderr: "no\n" });
    expect(await Effect.runPromise(quickCommand("/no/such/program", [], {}))).toEqual({ code: 1, stdout: "", stderr: "spawn /no/such/program ENOENT" });
  });
});
