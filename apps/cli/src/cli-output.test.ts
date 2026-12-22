/** What reaches a program or a script that reads the CLI's output. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { cliTests } from "./commands/testing";
import { runFactorifyCli } from "./factorify-cli";

const { open } = cliTests();

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A server that answers everything with this body, as itself. */
const answering = async (body: string): Promise<string> => {
  const server = createServer((_req, res) => res.end(body));
  cleanups.push(() => void server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
};

/** `factorify` as a program of its own. */
const factorify = (baseUrl: string, ...args: ReadonlyArray<string>) => {
  const cli = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./factorify-cli.ts", import.meta.url)), ...args], {
    env: { PATH: process.env["PATH"], FACTORIFY_URL: baseUrl },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => void cli.kill("SIGKILL"));
  return cli;
};

it("prints a long answer in full to a reader that takes its time", async () => {
  const body = JSON.stringify({ events: "x".repeat(1_000_000) });
  const cli = factorify(await answering(body), "events", "list");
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
  const baseUrl = await answering("<!doctype html><title>Sign in</title>");
  const pushed = await runFactorifyCli(["queues", "pause", "default"], { baseUrl });
  expect(pushed).toMatchObject({ exitCode: 1, stdout: "<!doctype html><title>Sign in</title>\n" });
  expect(pushed.stderr).toContain("not JSON");
  expect((await runFactorifyCli(["status"], { baseUrl })).exitCode).toBe(1);
});
