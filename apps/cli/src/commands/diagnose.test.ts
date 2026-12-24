/** What the diagnosis and the status look like in a terminal, from a real control plane. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exampleVerticals } from "@factorify/control-plane/testing";
import { expect, it } from "vitest";
import { parseJson, tempDir } from "@factorify/testing/testing";
import { runFactorifyCli } from "../factorify-cli";
import { open, VERSION } from "./testing";

/** A folder with a built page. */
const page = (): string => {
  const dir = tempDir();
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<!doctype html>");
  expect(existsSync(join(dir, "index.html"))).toBe(true);
  return dir;
};

it("says what one run waits for, and what to do about it", async () => {
  const cp = await open();
  await cp.push("run_rivers", "Rivers of Europe");
  const attempt = await (await cp.worker()).take();
  await attempt.step("write");
  await attempt.askFor("approve");
  expect(await cp.cli("diagnose", "run_riv")).toEqual({
    exitCode: 0,
    stderr: "",
    stdout: [
      'run_rivers  "Rivers of Europe"  (example-editorial, article@1)',
      'It waits for a person, at "approve".',
      "",
      'It has waited a moment for a person to decide "approve".',
      '  To do: Decide it: pnpm factorify approve run_rivers, pnpm factorify reject run_rivers, or pnpm factorify send-back run_rivers --note "what to change". That goes back to "write".',
      "",
    ].join("\n"),
  });
  const json = await cp.cli("diagnose", "run_rivers", "--json");
  expect(parseJson(json.stdout)).toMatchObject({ run: { id: "run_rivers" }, findings: [{ code: "waits_for_review" }] });
  expect(await cp.cli("diagnose", "run_x")).toMatchObject({ exitCode: 1, stderr: 'No run\'s id is or begins with "run_x".\n' });
});

it("goes over the whole system, marks what needs doing, and ends with 1 until it is done", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "config.toml"), "[control_plane]\nport = 4310\n");
  const cp = await open({ dir, configPath: join(dir, "config.toml") });
  const broken = await cp.cli("diagnose");
  expect(broken).toMatchObject({ exitCode: 1, stderr: "" });
  const lines = broken.stdout.split("\n");
  expect(lines[0]).toBe(`ok  The control plane runs ${VERSION}.`);
  expect(broken.stdout).toContain(
    [
      "!!  1 setting in config.toml does nothing, or not what it says.",
      "      line 2: control_plane.port",
    ].join("\n"),
  );
  expect(broken.stdout).toContain("\n    To do: Change or delete those lines, and restart the control plane.\n");
  expect(broken.stdout).toContain("!!  No worker is registered, so no run is carried out.\n    To do: Start one: pnpm factorify worker start\n");
  // The page and the backup are missing too.
  expect(lines.at(-2)).toBe("4 things to do.");
});

it("says which vertical did not load, in the diagnosis and in the status", async () => {
  const verticalsDir = exampleVerticals();
  mkdirSync(join(verticalsDir, "films"));
  writeFileSync(join(verticalsDir, "films", "index.mjs"), 'throw new Error("There is no key");');
  const cp = await open({ verticalsDir });
  const told = [
    "!!  When the control plane started, 1 part of the verticals could not be used.",
    "      Failed to load vertical plugin films: There is no key",
    "    To do: Put it right, see that pnpm factorify verticals finds nothing wrong, and restart the control plane.",
    "",
  ].join("\n");
  for (const [command, code] of [["diagnose", 1], ["status", 0]] as const) {
    const { exitCode, stdout } = await cp.cli(command);
    expect(stdout).toContain(told);
    expect(exitCode).toBe(code);
  }
});

it("ends with 0 once nothing needs doing", async () => {
  const cp = await open({ webDistDir: page() });
  await cp.worker();
  await cp.post("/v1/admin/backup-db", {});
  const { exitCode, stdout } = await cp.cli("diagnose");
  expect(stdout).toContain("ok  w1 (studio) is online");
  expect(stdout.trimEnd().split("\n").at(-1)).toBe("Nothing needs doing.");
  expect(exitCode).toBe(0);
  const json = await cp.cli("diagnose", "--json");
  expect(json.exitCode).toBe(0);
  expect(parseJson(json.stdout)).toMatchObject({ version: VERSION, pageBuilt: true });
});

it("says how to start a control plane that does not answer", async () => {
  const cp = await open();
  await cp.close();
  for (const argv of [["diagnose"], ["review"], ["status"], ["watch"], ["cancel", "run_x"]]) {
    const { exitCode, stdout, stderr } = await cp.cli(...argv);
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/^No control plane answers at http:\/\/127\.0\.0\.1:\d+ \(.+\)\. Start it, or say where it is with FACTORIFY_URL\.\n$/);
  }
});

it("shows every machine with its version, and every queue", async () => {
  const cp = await open({ webDistDir: page() });
  await cp.worker("w1", "studio");
  await cp.worker("w2", "mini", "1.3.0+fffffff");
  await cp.push("run_a", "One");
  await cp.push("run_b", "Two");
  await (await cp.worker("w1", "studio")).take();
  await cp.post("/v1/queues", { id: "nights", maxConcurrency: 2 });
  await cp.post("/v1/queues/nights/pause", {});
  const { exitCode, stdout } = await cp.cli("status");
  expect(exitCode).toBe(0);
  expect(stdout).toBe(
    [
      `Factorify ${VERSION} at ${cp.base}. The workbench's page is built.`,
      "",
      "Workers",
      `  w2 (mini)    online  1.3.0+fffffff, not the control plane's  0 of 3 runs  article@1`,
      `  w1 (studio)  online  ${VERSION}                           0 of 3 runs  article@1`,
      "",
      "Queues",
      "  default  active  1 of 3 running  1 waiting",
      "  nights   paused  0 of 2 running  0 waiting",
      "",
    ].join("\n"),
  );
});

it("keeps the old output of status for scripts, and says when a control plane has nothing to show", async () => {
  const cp = await open();
  const json = await cp.cli("status", "--json");
  expect(json.stdout).toMatch(/^Health \(200\): \{.+\}\nWorkers \(200\): \{"workers":\[\]\}\nQueues \(200\): \{.+\}\n$/);
  expect((await cp.cli("status")).stdout).toContain("Workers\n  None is registered. Start one: pnpm factorify worker start\n");
});

it("says that something else answers, or a version that does not know the command", async () => {
  const strange = await runFactorifyCli(["diagnose"], { baseUrl: "http://cp.local", fetchImpl: async () => new Response('{"ok":true}') });
  expect(strange).toMatchObject({ exitCode: 1, stderr: "What answers at http://cp.local is not a control plane of this version. Is the address right, and is it up to date?\n" });
  const older = await runFactorifyCli(["diagnose"], {
    baseUrl: "http://cp.local",
    fetchImpl: async () => new Response('{"error":"Not found","path":"/v1/diagnosis"}', { status: 404 }),
  });
  expect(older).toMatchObject({ exitCode: 1, stderr: "The control plane at http://cp.local is older than this command. Update it: pnpm factorify update\n" });
  const locked = await runFactorifyCli(["review"], {
    baseUrl: "http://cp.local",
    fetchImpl: async () => new Response('{"error":"Operator token required","code":"unauthorized"}', { status: 401 }),
  });
  expect(locked).toMatchObject({ exitCode: 1, stderr: "Operator token required. Set FACTORIFY_OPERATOR_TOKEN to the token that the control plane was started with.\n" });
});
