/** The workers of one machine as processes of their own, which share nothing but a folder. */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "@factorify/testing/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GpuWorkerSettings } from "./test-gpu-worker";

const PROGRAM = fileURLToPath(new URL("./test-gpu-worker.ts", import.meta.url));

const started: Array<ChildProcess> = [];
afterEach(() => {
  for (const each of started.splice(0)) each.kill("SIGKILL");
});

const machine = () => {
  const dir = tempDir();
  const [folder, log, go] = [join(dir, "machine"), join(dir, "log"), join(dir, "go")];
  /** What the workers wrote down, in the order they did it. */
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  /** Who did this, in that order. */
  const whose = (deed: string) => lines().flatMap((line) => (line.endsWith(` ${deed}`) ? [line.slice(0, -deed.length - 1)] : []));
  const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 10 });
  return {
    folder,
    whose,
    /** Every task that started was the next to end, so no other was on the GPU meanwhile. */
    expectOneAtATime: () => expect(lines().filter((line) => / (starts|ends)$/.test(line))).toEqual(whose("starts").flatMap((task) => [`${task} starts`, `${task} ends`])),
    until,
    /** Answers once all of them are up. */
    start: async (...workers: ReadonlyArray<Omit<GpuWorkerSettings, "folder" | "log" | "go">>) => {
      const all = workers.map((worker) => {
        const settings: GpuWorkerSettings = { ...worker, folder, log, go };
        const child = spawn(process.execPath, ["--import", "tsx", PROGRAM, JSON.stringify(settings)], { stdio: ["ignore", "inherit", "inherit"] });
        started.push(child);
        return { child, ended: new Promise<number | null>((resolve) => child.once("close", resolve)) };
      });
      await until(() => expect(whose("is up")).toHaveLength(started.length));
      return all;
    },
    go: () => writeFileSync(go, ""),
  };
};

describe("several workers on one GPU", () => {
  const names = ["a", "b", "c", "d", "e"];

  // @spec INV-WF-065, INV-WF-067
  it("use it one at a time, first come, first served, and leave it idle for no longer than they need to notice", async () => {
    const { start, go, whose, expectOneAtATime, folder } = machine();
    const workers = await start(...names.map((name) => ({ name, tasks: 6, taskMs: 5, waits: true })));
    const wentAtMs = Date.now();
    go();
    expect(await Promise.all(workers.map(({ ended }) => ended))).toEqual(names.map(() => 0));
    expect(Date.now() - wentAtMs).toBeLessThan(10_000);
    expectOneAtATime();
    const [asked, turns] = [whose("asks"), whose("starts")];
    expect(turns).toHaveLength(60);
    // Give or take one for each worker, since they do not write at the very moment they ask.
    for (const [place, task] of turns.entries()) expect(Math.abs(asked.indexOf(task) - place)).toBeLessThanOrEqual(names.length);
    expect(readdirSync(folder)).toEqual([]);
  }, 40_000);

  // @spec INV-WF-065
  it("never start two tasks at once, however often they all reach for it at the same moment", async () => {
    const { start, go, whose, expectOneAtATime } = machine();
    const workers = await start(...names.map((name) => ({ name, tasks: 100, taskMs: 1, waits: false })));
    go();
    expect(await Promise.all(workers.map(({ ended }) => ended))).toEqual(names.map(() => 0));
    expectOneAtATime();
    expect(whose("starts").length).toBeGreaterThan(50);
  }, 40_000);

  // @spec INV-WF-068
  it.each([
    ["is killed", "SIGKILL", {}],
    ["hangs", "SIGSTOP", { renewEveryMs: 200 }],
  ] as const)("go on when one that has it %s", async (_, signal, settings) => {
    const { start, go, until, whose } = machine();
    go();
    const [doomed] = await start({ name: "doomed", tasks: 1, taskMs: 60_000, waits: true, ...settings });
    await until(() => expect(whose("starts")).toHaveLength(1));
    const others = await start(...["a", "b"].map((name) => ({ name, tasks: 3, taskMs: 5, waits: true, ...settings })));
    await until(() => expect(whose("asks")).toHaveLength(6));
    expect(whose("starts")).toEqual(["doomed1"]);
    doomed?.child.kill(signal);
    expect(await Promise.all(others.map(({ ended }) => ended))).toEqual([0, 0]);
    expect(whose("ends")).toHaveLength(12);
  }, 40_000);
});
