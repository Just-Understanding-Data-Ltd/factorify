/** Keeping the machine awake, with stand-ins for the system's programs: the real ones must never start in a test. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@factorify/testing/testing";
import { afterEach, expect, it, vi } from "vitest";
import { makeMachineAwake } from "./machine-awake";
import { fakeProgram, isAlive } from "./test-support";

afterEach(() => {
  vi.unstubAllEnvs();
});

// @spec INV-WF-091
it.each([
  ["darwin", "caffeinate", `-i -w ${process.pid}`],
  ["linux", "systemd-inhibit", `--what=idle --who=Factorify --why=A worker holds a run tail --pid=${process.pid} -f /dev/null`],
] as const)("starts one program on %s with the first run, which is told to end with this process, and stops it after the last", async (platform, program, args) => {
  const dir = tempDir();
  const log = join(dir, "log");
  // What it started ends with it.
  fakeProgram(dir, program, [`sleep 60 & echo "$! $*" >> '${log}'`, "wait"]);
  vi.stubEnv("PATH", `${dir}:${process.env["PATH"] ?? ""}`);
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const awake = makeMachineAwake(platform);
  awake.hold();
  await vi.waitFor(() => expect(lines()).toEqual([expect.stringMatching(/^\d+ /)]), { timeout: 5_000 });
  const pid = Number(lines()[0]?.split(" ")[0]);
  expect(lines()[0]).toBe(`${pid} ${args}`);
  awake.hold();
  awake.letGo();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect([lines().length, isAlive(pid)]).toEqual([1, true]);
  awake.letGo();
  await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 5_000 });
  awake.hold();
  await vi.waitFor(() => expect(lines()).toHaveLength(2), { timeout: 5_000 });
  awake.letGo();
});

// @spec INV-WF-091
it.each(["darwin", "linux", "win32"] as const)("does nothing on %s where there is no such program", async (platform) => {
  vi.stubEnv("PATH", tempDir());
  const awake = makeMachineAwake(platform);
  awake.hold();
  await new Promise((resolve) => setTimeout(resolve, 50));
  awake.letGo();
});
