/** What reaches a program or a script that reads the CLI's output. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { serve } from "@factorify/testing/testing";
import { expect, it, onTestFinished } from "vitest";
import { open } from "./commands/testing";
import { runFactorifyCli } from "./factorify-cli";

/** `factorify` as a program of its own. */
const factorify = (baseUrl: string, ...args: ReadonlyArray<string>) => {
  const cli = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./factorify-cli.ts", import.meta.url)), ...args], {
    env: { PATH: process.env["PATH"], FACTORIFY_URL: baseUrl },
    stdio: ["ignore", "pipe", "pipe"],
  });
  onTestFinished(() => void cli.kill("SIGKILL"));
  return cli;
};

it("prints a long answer in full to a reader that takes its time", async () => {
  const body = JSON.stringify({ events: "x".repeat(1_000_000) });
  const cli = factorify(await serve((_req, res) => res.end(body)), "events", "list");
  const exit = new Promise<number | null>((resolve) => cli.once("close", resolve));
  let read = 0;
  for await (const chunk of cli.stdout) {
    if (read === 0) await pause(200);
    read += String(chunk).length;
  }
  expect(read).toBe(body.length + 1);
  expect(await exit).toBe(0);
}, 30_000);

it("ends without a complaint when its reader has had enough", async () => {
  const plane = await open();
  await plane.push("run_rivers", "Rivers of Europe");
  const cli = factorify(plane.base, "watch", "run_rivers");
  let complaints = "";
  cli.stderr.on("data", (chunk) => (complaints += String(chunk)));
  const exit = once(cli, "exit");
  await once(cli.stdout, "data");
  cli.stdout.destroy();
  await plane.cli("cancel", "run_rivers");
  await exit;
  expect(complaints).toBe("");
}, 30_000);

it("fails when what answers is not the control plane", async () => {
  const baseUrl = await serve((_req, res) => res.end("<!doctype html><title>Sign in</title>"));
  const pushed = await runFactorifyCli(["queues", "pause", "default"], { baseUrl });
  expect(pushed).toMatchObject({ exitCode: 1, stdout: "<!doctype html><title>Sign in</title>\n" });
  expect(pushed.stderr).toContain("not JSON");
  expect((await runFactorifyCli(["status"], { baseUrl })).exitCode).toBe(1);
});
