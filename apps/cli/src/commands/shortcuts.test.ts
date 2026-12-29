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
