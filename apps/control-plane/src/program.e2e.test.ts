/** The control plane as a program of its own, with the settings of its environment. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "@factorify/testing/testing";
import { expect, it, onTestFinished, vi } from "vitest";

const start = (home: string, settings: Readonly<Record<string, string>>) => {
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./index.ts", import.meta.url))], {
    cwd: home,
    env: { PATH: process.env["PATH"], HOME: home, ...settings },
    stdio: ["ignore", "pipe", "pipe"],
  });
  onTestFinished(() => void child.kill("SIGKILL"));
  return child;
};

it("takes a setting that is left blank for one that is not set, and so keeps its database", async () => {
  const home = tempDir();
  const blank = { FACTORIFY_BIND_HOST: "", FACTORIFY_SQLITE_PATH: "", FACTORIFY_CONFIG_PATH: "", FACTORIFY_VERTICALS_DIR: "" };
  const child = start(home, { FACTORIFY_PORT: "0", ...blank });
  let log = "";
  for (const output of [child.stdout, child.stderr]) output.on("data", (chunk) => (log += String(chunk)));
  await vi.waitFor(() => expect(log).toMatch(/listening on http:\/\/127\.0\.0\.1:\d+ /), 20_000);
  expect(existsSync(join(home, ".local/state/factorify/factorify.db"))).toBe(true);
}, 30_000);

it.each([
  ["FACTORIFY_PORT", "abc", "FACTORIFY_PORT must be a whole number from 0 to 65535"],
  ["FACTORIFY_BIND_HOST", "0.0.0.0", "Set FACTORIFY_WORKER_TOKEN before binding the control plane to 0.0.0.0; without it any caller can act as a worker."],
])("says in one line why it does not start when %s is %s", async (name, value, why) => {
  const child = start(tempDir(), { FACTORIFY_PORT: "0", [name]: value });
  let said = "";
  child.stderr.on("data", (chunk) => (said += String(chunk)));
  expect(await once(child, "close")).toEqual([1, null]);
  expect(said).toBe(`The control plane does not start: ${why}\n`);
}, 30_000);

it("says that it found no factory where FACTORIFY_VERTICALS_DIR says they are", async () => {
  const child = start(tempDir(), { FACTORIFY_PORT: "0", FACTORIFY_VERTICALS_DIR: "/nowhere" });
  let log = "";
  child.stdout.on("data", (chunk) => (log += String(chunk)));
  await vi.waitFor(() => expect(log).toContain("listening on"), 20_000);
  expect(log).toContain("No factory was found in /nowhere. FACTORIFY_VERTICALS_DIR says where they are, each in <name>/index.ts");
}, 30_000);

// @spec INV-DISPATCH-101
it("goes on when its log cannot be written", async () => {
  const taken = createServer().listen(0, "127.0.0.1");
  await once(taken, "listening");
  const address = taken.address();
  const port = String(typeof address === "object" ? address?.port : undefined);
  taken.close();
  const child = start(tempDir(), { FACTORIFY_PORT: port });
  // Before it logs that it listens.
  for (const output of [child.stdout, child.stderr]) output.destroy();
  await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200), 20_000);
  child.kill("SIGTERM");
  expect(await once(child, "exit")).toEqual([0, null]);
}, 30_000);
