import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { tempDir } from "@factorify/testing/testing";
import { Effect, Option } from "effect";
import { cpuSeconds, cpuSecondsOfStat, HangLimit, makeHangWatch } from "./hang-watch";
import { runProcess } from "./process";

const LIMIT_MS = 2_000;

/** Run a script of this JavaScript for at most `lastsMs`, and answer how it ended. */
const ran = (program: string, lastsMs: number, limit: Partial<HangLimit> = {}, dir = tempDir()) =>
  runProcess({
    process: { bin: process.execPath, args: ["-e", `setTimeout(()=>process.exit(7),${lastsMs});${program}`], env: {} },
    cwd: dir,
    timeoutMs: 20_000,
    onStdout: () => undefined,
  }).pipe(Effect.provideService(HangLimit, { afterMs: LIMIT_MS, ...limit }));

const BUSY = "const until=Date.now()+60000;while(Date.now()<until);";

describe("a program that does nothing", () => {
  // @spec INV-DISPATCH-116
  it.live("is stopped once it has printed nothing and computed nothing for the limit, long before its own time is up", () =>
    Effect.gen(function* () {
      const start = Date.now();
      expect(yield* ran("", 15_000)).toMatchObject({ exitCode: 143, timedOut: false, hungAfterMs: LIMIT_MS });
      expect(Date.now() - start).toBeGreaterThanOrEqual(LIMIT_MS);
      expect(Date.now() - start).toBeLessThan(10_000);
    }),
    20_000,
  );

  // @spec INV-DISPATCH-116
  it.live("is left alone while it prints now and then, on either output", () =>
    Effect.gen(function* () {
      const ends = yield* Effect.all(
        ["stdout", "stderr"].map((to) => ran(`setInterval(()=>process.${to}.write("."),500)`, 5_000)),
        { concurrency: "unbounded" },
      );
      expect(ends).toEqual(ends.map((end) => ({ ...end, exitCode: 7, hungAfterMs: undefined })));
    }),
    20_000,
  );

  // On a machine where many others compute, a program gets a small share of a processor. Linux's `ps` told its time in whole seconds, which it then did not fill within the limit.
  // @spec INV-DISPATCH-116
  it.live("is left alone while it computes only a little at a time, as on a busy machine", () =>
    Effect.gen(function* () {
      const end = yield* ran("setInterval(()=>{const until=Date.now()+40;while(Date.now()<until);},400)", 5_000);
      expect(end).toMatchObject({ exitCode: 7 });
      expect(end?.hungAfterMs).toBeUndefined();
    }),
    20_000,
  );

  // Such as with-gpu, which gives its command a group of its own.
  // @spec INV-DISPATCH-116
  it.live("is left alone while something it started computes, also in another process group", () =>
    Effect.gen(function* () {
      const dir = tempDir();
      writeFileSync(join(dir, "busy.cjs"), BUSY);
      const end = yield* ran(`const c=require("child_process").spawn(process.execPath,["busy.cjs"],{detached:true,stdio:"ignore"});process.on("exit",()=>c.kill("SIGKILL"))`, 5_000, {}, dir);
      expect(end).toMatchObject({ exitCode: 7 });
      expect(end?.hungAfterMs).toBeUndefined();
    }),
    20_000,
  );

  // @spec INV-DISPATCH-116
  it.live("is left alone where the limit is off, or while it waits for work that is done elsewhere", () =>
    Effect.gen(function* () {
      const ends = yield* Effect.all([ran("", 4_000, { afterMs: 0 }), ran("", 4_000, { isWaiting: () => true })], { concurrency: "unbounded" });
      expect(ends.map((end) => end?.exitCode)).toEqual([7, 7]);
    }),
    20_000,
  );
});

// @spec INV-DISPATCH-116
it.live("a program that a workflow starts itself can be watched in the same way", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* Effect.acquireRelease(
        Effect.sync(() => spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" })),
        (started) => Effect.sync(() => started.kill("SIGKILL")),
      );
      const watch = yield* makeHangWatch(child.pid ?? 0);
      const talking = setInterval(watch.heard, 200);
      expect(Option.isNone(yield* watch.hung.pipe(Effect.timeoutOption(3_500)))).toBe(true);
      clearInterval(talking);
      expect(yield* watch.hung).toBe(LIMIT_MS);
    }),
  ).pipe(Effect.provideService(HangLimit, { afterMs: LIMIT_MS })),
  20_000,
);

it("reads the processor time as macOS and as Linux write it", () => {
  expect(["0:01.50", "165:28.24", "00:01:05", "2-03:00:01", "?"].map(cpuSeconds)).toEqual([1.5, 9928.24, 65, 183_601, Number.NaN]);
});

it("reads the processor time to a hundredth where Linux keeps it, whatever the program is called", () => {
  const rest = "S 1 4242 4242 0 -1 4194304 500 0 0 0 37 5 900 900 20 0 11 0 100 1000000 250";
  expect([`4242 (node) ${rest}`, `4242 (a (odd) name) ${rest}`, "gone"].map(cpuSecondsOfStat)).toEqual([0.42, 0.42, Number.NaN]);
});
