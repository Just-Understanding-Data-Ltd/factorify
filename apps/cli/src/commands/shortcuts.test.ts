import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "@factorify/testing/testing";
import { open } from "./testing";

it("refuses a status or a group of runs that there is none of, and names those that there are", async () => {
  const cp = await open();
  await cp.push("run_rivers", "Rivers of Europe");
  for (const command of [["runs", "list"], ["cp", "runs.list"]]) {
    const answers = async (...option: ReadonlyArray<string>) => {
      const { exitCode, stdout } = await cp.cli(...command, ...option);
      return `${exitCode} ${stdout}`;
    };
    expect(await answers("--status", "nope")).toMatch(/^1 .*\(allowed: queued, running, .*, failed, .*timed_out\)/);
    expect(await answers("--bucket", "nope")).toMatch(/^1 .*\(allowed: all, human-approval, /);
    expect(await answers("--status", "queued")).toMatch(/^0 .*run_rivers/);
  }
});

it("starts the runs of a file for a workspace, and lists the runs and the workspaces of one", async () => {
  const cp = await open();
  const dir = tempDir();
  const [json, csv] = [join(dir, "items.json"), join(dir, "items.csv")];
  writeFileSync(json, JSON.stringify([{ runId: "run_north", title: "Northern rivers", payloadJson: "{}" }]));
  writeFileSync(csv, "title\nSouthern rivers\n");
  expect((await cp.cli("queues", "push", "--factory", "example-editorial", "--workspace", "north", "--file", json)).exitCode).toBe(0);
  expect((await cp.cli("queues", "push-csv", csv, "default", "example-editorial", "--workspace", "south")).exitCode).toBe(0);
  await cp.push("run_free", "Rivers of nobody");

  /** Which of the three a command tells of. */
  const told = async (...argv: ReadonlyArray<string>) => {
    const { exitCode, stdout } = await cp.cli(...argv);
    expect(exitCode, argv.join(" ")).toBe(0);
    return ["Northern", "Southern", "nobody"].filter((word) => stdout.includes(word));
  };
  for (const command of [["runs", "list"], ["cp", "runs.list"]]) {
    expect(await told(...command)).toEqual(["Northern", "Southern", "nobody"]);
    expect(await told(...command, command[0] === "cp" ? "--workspaceId" : "--workspace", "north")).toEqual(["Northern"]);
    expect(await told(...command, command[0] === "cp" ? "--workspaceId" : "--workspace", "south")).toEqual(["Southern"]);
    expect(await told(...command, command[0] === "cp" ? "--workspaceId" : "--workspace", "west")).toEqual([]);
  }
  const { stdout } = await cp.cli("workspaces", "list");
  expect(stdout).toMatch(/"workspaceId":\s*"south"[^]*"workspaceId":\s*"north"[^]*"runsWithoutWorkspace":\s*1/);

  // A name that cannot be one starts nothing.
  const refused = await cp.cli("queues", "push", "--factory", "example-editorial", "--workspace", "two words", "--file", json);
  expect(refused.exitCode).toBe(1);
  expect(`${refused.stdout}${refused.stderr}`).toContain("A workspace id has 1 to 128 letters, digits and . _ - : @");
});

// @spec INV-DISPATCH-120
it("sets, reads and takes off the budget of a workspace, and a start past it says what was spent", async () => {
  const cp = await open();
  const dir = tempDir();
  const items = join(dir, "items.json");
  writeFileSync(items, JSON.stringify([{ runId: "run_north", title: "Northern rivers", payloadJson: "{}" }]));
  const said = async (...argv: ReadonlyArray<string>) => {
    const { exitCode, stdout, stderr } = await cp.cli(...argv);
    return `${exitCode} ${stdout}${stderr}`;
  };
  expect(await said("workspaces", "budget", "north")).toMatch(/^0 [^]*"budget":\s*null/);

  // What cannot be a limit is said before anything is asked of the control plane.
  expect(await said("workspaces", "set-budget", "north")).toMatch(/^2 [^]*Name at least one option to change\. To take the budget off: factorify workspaces remove-budget <workspaceId>/);
  expect(await said("workspaces", "set-budget", "north", "--monthly-usd", "lots")).toMatch(/^2 [^]*--monthly-usd cannot be "lots"\. It takes an amount in dollars, such as 25 or 0\.5/);
  expect(await said("workspaces", "set-budget", "north", "--monthly-usd", "-5")).toMatch(/^2 /);
  expect(await said("workspaces", "set-budget", "north", "--max-concurrent-runs", "1.5")).toMatch(/^2 [^]*--max-concurrent-runs cannot be "1\.5"\. It takes a whole number, or none to take it off/);
  expect(await said("workspaces", "set-budget", "north", "--monthly-usd", "none")).toMatch(/^1 [^]*That would leave workspace \\"north\\" without a limit\. Take its budget off with workspaces\.removeBudget instead/);
  expect(await said("workspaces", "set-budget", "north", "--max-concurrent-runs", "0")).toMatch(/^1 /);
  expect(await said("workspaces", "set-budget", "two words", "--monthly-usd", "5")).toMatch(/^1 [^]*A workspace id has 1 to 128 letters/);
  expect(await said("workspaces", "budget", "north")).toMatch(/"budget":\s*null/);

  expect(await said("workspaces", "set-budget", "north", "--monthly-usd", "0", "--per-run-usd", "0.5", "--max-concurrent-runs", "2")).toMatch(
    /^0 [^]*"perRunUsdCap":\s*0\.5,[^]*"monthlyUsdCap":\s*0,[^]*"maxConcurrentRuns":\s*2/,
  );
  expect(await said("workspaces", "usage", "north")).toMatch(/^0 [^]*"spentUsd":\s*0,[^]*"remainingUsd":\s*0,[^]*"exhausted":\s*true/);
  const refused = await said("queues", "push", "--factory", "example-editorial", "--workspace", "north", "--file", items);
  expect(refused).toMatch(/^1 [^]*Workspace \\"north\\" has a monthly budget of \$0\.00, so nothing is started for it until the budget is raised[^]*"code":"budget_exceeded"[^]*"spentUsd":0,"remainingUsd":0/);

  // A limit that is not named stays as it was, and none takes one off. The whole budget at once is `cp workspaces.setBudget`.
  expect(await said("workspaces", "set-budget", "north", "--monthly-usd", "12.5")).toMatch(/^0 [^]*"perRunUsdCap":\s*0\.5,[^]*"monthlyUsdCap":\s*12\.5,[^]*"maxConcurrentRuns":\s*2/);
  expect(await said("workspaces", "set-budget", "north", "--per-run-usd", "none", "--max-concurrent-runs", "none")).toMatch(/^0 [^]*"perRunUsdCap":\s*null,[^]*"monthlyUsdCap":\s*12\.5,[^]*"maxConcurrentRuns":\s*null/);
  expect(await said("cp", "workspaces.setBudget", "--workspaceId", "north", "--maxConcurrentRuns", "3")).toMatch(/^0 [^]*"perRunUsdCap":\s*null,[^]*"monthlyUsdCap":\s*null,[^]*"maxConcurrentRuns":\s*3/);
  expect(await said("workspaces", "set-budget", "north", "--monthly-usd", "12.5", "--max-concurrent-runs", "none")).toMatch(/^0 [^]*"monthlyUsdCap":\s*12\.5,[^]*"maxConcurrentRuns":\s*null/);
  expect(await said("queues", "push", "--factory", "example-editorial", "--workspace", "north", "--file", items)).toMatch(/^0 /);
  expect(await said("workspaces", "remove-budget", "north")).toMatch(/^0 /);
  expect(await said("workspaces", "remove-budget", "north")).toMatch(/^1 [^]*Workspace \\"north\\" has no budget/);
  expect(await said("cp", "workspaces.usage", "--workspaceId", "north")).toMatch(/^0 [^]*"budget":\s*null,[^]*"activeRuns":\s*1/);
});

// @spec INV-DISPATCH-127
it("sets an outbound webhook up, shows its secret once, and changes, tries and removes it", async () => {
  const cp = await open();
  const said = async (...argv: ReadonlyArray<string>) => {
    const { exitCode, stdout, stderr } = await cp.cli("outbound-webhooks", ...argv);
    return `${exitCode} ${stdout}${stderr}`;
  };
  const create = (...more: ReadonlyArray<string>) => said("create", "--name", "Product", ...more);

  expect(await create("--url", "https://hooks.example.com/f")).toMatch(/^2 [^]*--events is missing/);
  expect(await create("--url", "http://127.0.0.1:9/hook", "--events", "run.completed")).toMatch(/^1 [^]*\\"127\.0\.0\.1\\" leads to this machine or a private network, where a webhook is not sent/);
  expect(await create("--url", "https://hooks.example.com/f", "--events", "run.started")).toMatch(/^1 [^]*run\.waiting_for_review[^]*run\.completed[^]*run\.failed/);
  expect(await create("--url", "https://hooks.example.com/f", "--events", "run.failed", "--enabled", "maybe")).toMatch(/^2 [^]*--enabled cannot be "maybe"\. It takes true or false/);
  expect(await said("list")).toMatch(/^0 [^]*"webhooks":\s*\[\]/);

  const made = await create("--url", "https://hooks.example.com/f", "--events", "run.completed,run.failed", "--workspace", "north", "--workbench-url", "https://factory.example.com");
  expect(made).toMatch(/^0 [^]*"workspaceId":\s*"north"[^]*"workbenchUrl":\s*"https:\/\/factory\.example\.com"[^]*"signingSecretOnce":\s*"whsec_[0-9a-f]{48}"/);
  const id = /"id":\s*"(owh_[0-9a-f]+)"/.exec(made)?.[1] ?? "";
  const secret = /whsec_[0-9a-f]{48}/.exec(made)?.[0] ?? "none";
  for (const shown of [await said("list"), await said("show", id), await said("deliveries", id)]) {
    expect(shown).toMatch(/^0 /);
    expect(shown).not.toContain(secret);
  }
  expect(await said("list")).toMatch(/"events":\s*\[\s*"run\.completed",\s*"run\.failed"\s*\]/);

  expect(await said("update", id)).toMatch(/^2 [^]*Name at least one option to change\. To see it: factorify outbound-webhooks show <webhookId>/);
  expect(await said("update", id, "--workbench-url", "none")).toMatch(/^0 [^]*"workbenchUrl":\s*null/);
  expect(await said("update", id, "--enabled", "false", "--events", "run.failed")).toMatch(/^0 [^]*"events":\s*\[\s*"run\.failed"\s*\][^]*"enabled":\s*false/);
  expect(await said("ping", id)).toMatch(/^1 /);
  expect(await said("update", id, "--enabled", "true")).toMatch(/^0 [^]*"name":\s*"Product"[^]*"enabled":\s*true/);
  expect(await said("ping", id)).toMatch(/^0 [^]*"eventType":\s*"webhook\.ping"/);
  expect(await said("deliveries", id, "--limit", "5")).toMatch(/^0 [^]*"eventType":\s*"webhook\.ping"/);
  expect(await said("deliveries", id, "--limit", "0")).toMatch(/^2 --limit cannot be "0"/);

  const rotated = await said("rotate-secret", id);
  expect(rotated).toMatch(/^0 [^]*"signingSecretOnce":\s*"whsec_[0-9a-f]{48}"/);
  expect(rotated).not.toContain(secret);
  expect(await said("delete", id)).toMatch(/^0 /);
  expect(await said("show", id)).toMatch(/^1 [^]*There is no outbound webhook/);
});
