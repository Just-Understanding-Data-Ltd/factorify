import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { writeFiles } from "@factorify/testing/testing";
import { isAlive } from "./together.ts";

const TOGETHER = new URL("./together.ts", import.meta.url).href;

/** A server that starts another program, and leaves the ending of it to others. */
const SERVER = `import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
if (process.argv[2]) process.on("SIGTERM", () => undefined);
else spawn(process.execPath, [import.meta.filename, "stubborn"], { stdio: "ignore" });
appendFileSync("pids", process.pid + "\\n");
setTimeout(() => process.exit(), 60_000);
`;
const MAIN = `import { runTogether } from ${JSON.stringify(TOGETHER)};
const server = (name) => ({ name, run: [process.execPath, "server.mjs"], cwd: process.cwd() });
console.log("ended:", await runTogether([server("first"), server("second")], 1_000));
`;

/** Starts two servers through a pnpm that, like the real one, passes nothing on. */
const start = async () => {
  const folder = mkdtempSync(join(tmpdir(), "factorify-together-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  writeFiles(folder, { "server.mjs": SERVER, "main.mjs": MAIN, pnpm: '#!/bin/sh\n"$NODE" main.mjs & echo $! > main\nwait\n' });
  chmodSync(join(folder, "pnpm"), 0o755);
  const pnpm = spawn(join(folder, "pnpm"), [], { cwd: folder, env: { ...process.env, NODE: process.execPath }, stdio: ["ignore", "pipe", "inherit"] });
  let said = "";
  pnpm.stdout.on("data", (chunk) => (said += String(chunk)));
  const read = (file: string) => readFileSync(join(folder, file), "utf8").trim().split("\n").map(Number);
  await vi.waitFor(() => expect(read("pids")).toHaveLength(4), { timeout: 10_000 });
  const pids = [...read("pids"), ...read("main")];
  onTestFinished(() => pids.forEach((pid) => isAlive(pid) && process.kill(pid, "SIGKILL")));
  return { pnpm, main: read("main")[0] ?? 0, servers: read("pids"), allEnd: () => vi.waitFor(() => expect(pids.filter(isAlive)).toEqual([]), { timeout: 15_000 }), said: () => said };
};

describe("servers that run together", { timeout: 30_000 }, () => {
  it("end with all that they started, whichever way they are stopped", async () => {
    const stop = {
      "the pnpm that started them is killed": ({ pnpm }: { pnpm: ChildProcess }) => void pnpm.kill("SIGKILL"),
      "their own process is killed": ({ main }: { main: number }) => void process.kill(main, "SIGKILL"),
      "their own process is asked to end": ({ main }: { main: number }) => void process.kill(main, "SIGTERM"),
      "one of them ends": ({ servers }: { servers: ReadonlyArray<number> }) => servers.slice(0, 1).forEach((pid) => process.kill(pid, "SIGKILL")),
    };
    const said = await Promise.all(
      Object.entries(stop).map(async ([how, act]) => {
        const running = await start();
        act(running);
        await running.allEnd();
        return `${how}. ${running.said().trim().replace(/first|second/, "one of them")}`;
      }),
    );
    expect(said).toEqual([
      "the pnpm that started them is killed. ended: undefined",
      "their own process is killed. ",
      "their own process is asked to end. ended: undefined",
      "one of them ends. ended: one of them",
    ]);
  });
});
