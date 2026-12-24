import { expect, it } from "vitest";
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
