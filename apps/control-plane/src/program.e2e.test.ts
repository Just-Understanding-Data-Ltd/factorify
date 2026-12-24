/** The control plane as a program of its own, with the settings of its environment. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "@factorify/testing/testing";
import { expect, it, onTestFinished, vi } from "vitest";

it("takes a setting that is left blank for one that is not set, and so keeps its database", async () => {
  const home = tempDir();
  const blank = { FACTORIFY_BIND_HOST: "", FACTORIFY_SQLITE_PATH: "", FACTORIFY_CONFIG_PATH: "", FACTORIFY_VERTICALS_DIR: "" };
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./index.ts", import.meta.url))], {
    cwd: home,
    env: { PATH: process.env["PATH"], HOME: home, FACTORIFY_PORT: "0", ...blank },
    stdio: ["ignore", "pipe", "pipe"],
  });
  onTestFinished(() => void child.kill("SIGKILL"));
  let log = "";
  for (const output of [child.stdout, child.stderr]) output.on("data", (chunk) => (log += String(chunk)));
  await vi.waitFor(() => expect(log).toMatch(/listening on http:\/\/127\.0\.0\.1:\d+ /), 20_000);
  expect(existsSync(join(home, ".local/state/factorify/factorify.db"))).toBe(true);
}, 30_000);
