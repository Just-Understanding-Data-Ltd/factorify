import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { isAlive } from "./guard";

describe("whether a process is there", () => {
  it("counts one that belongs to somebody else, which it may not signal", () => {
    // The system's first process: root's, for everybody but root.
    expect(isAlive(1)).toBe(true);
  });

  it("tells of a program, and of its group, until it has ended", async () => {
    const child = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
    const pid = child.pid ?? Number.NaN;
    expect([isAlive(pid), isAlive(-pid)]).toEqual([true, true]);
    child.kill("SIGKILL");
    await once(child, "exit");
    expect([isAlive(pid), isAlive(-pid)]).toEqual([false, false]);
  });
});
