/** How the service ends, which is all that whoever restarts it sees. */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const SERVICE = fileURLToPath(new URL("./index.ts", import.meta.url));
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const start = (env: Readonly<Record<string, string>>) => {
  const service = spawn(process.execPath, ["--import", "tsx", SERVICE], {
    env: { PATH: process.env["PATH"], HOME: tmpdir(), FACTORIFY_VERTICALS_DIR: "/nowhere", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => void service.kill("SIGKILL"));
  let stderr = "";
  service.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const ended = new Promise<{ readonly code: number | null; readonly stderr: string }>((resolve) => service.once("close", (code) => resolve({ code, stderr })));
  return { service, ended };
};

it("fails, and says why, when it cannot start", async () => {
  const lanes = await start({ FACTORIFY_LANES: "gpu" }).ended;
  expect(lanes).toMatchObject({ code: 1 });
  expect(lanes.stderr).toContain("failed: Lanes:");
  const folder = await start({ FACTORIFY_VERTICALS_DIR: SERVICE }).ended;
  expect(folder).toMatchObject({ code: 1 });
  expect(folder.stderr).toContain("ENOTDIR");
}, 30_000);

it("ends well when it is told to stop", async () => {
  const server = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"job":null}'));
  cleanups.push(() => void server.close());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const { service, ended } = start({ FACTORIFY_CONTROL_PLANE_URL: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}` });
  service.stdout.once("data", () => service.kill("SIGTERM"));
  expect((await ended).code).toBe(0);
}, 30_000);
