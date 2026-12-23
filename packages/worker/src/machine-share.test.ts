/** What the workers of one machine tell each other, through real files in a folder of the test's own. */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { othersQueue, workerQueue } from "@factorify/application/control-plane/worker";
import { must, tempDir } from "@factorify/testing/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { machineFolder, type MachineShare, openMachineShare } from "./machine-share";

const film = workerQueue("film", { slots: 1, resource: "gpu", memoryGb: 20 });
const render = workerQueue("render", 3);
const agent = workerQueue("agent", 4);
const nothing = { running: [], waiting: [] };
const nobody = { ...nothing, isDeciding: false };
const running = (sinceMs = 1) => ({ running: [{ queues: [film], sinceMs }], waiting: [] });

const open: Array<MachineShare> = [];
const share = (folder: string, settings: Omit<NonNullable<Parameters<typeof openMachineShare>[0]>, "folder"> = {}) => {
  const opened = openMachineShare({ folder, ...settings });
  open.push(opened);
  return opened;
};
afterEach(() => {
  vi.useRealTimers();
  for (const each of open.splice(0)) each.tell(nothing);
});
const filesIn = (folder: string) => (existsSync(folder) ? readdirSync(folder) : []);

describe("what a worker tells the machine's others", () => {
  it("is what its tasks take of the GPU and the memory, in which GPU queue, and nothing of its providers", () => {
    const folder = join(tempDir(), "state", "machine");
    const [one, two] = [share(folder), share(folder)];
    one.tell({ running: [{ queues: [agent, film], sinceMs: 5 }], waiting: [{ queues: [render], sinceMs: 7 }, { queues: [agent], sinceMs: 8 }] });
    const { running: runs, waiting } = two.others();
    expect(runs).toEqual([{ queues: [othersQueue(film)], sinceMs: 5 }]);
    expect(waiting).toEqual([{ queues: [othersQueue(render)], sinceMs: 7 }]);
    expect(one.others()).toEqual(nobody);
  });

  it("leaves no file once there is nothing to tell", () => {
    const folder = tempDir();
    const [one, two] = [share(folder), share(folder)];
    one.tell(running());
    expect(filesIn(folder)).toHaveLength(1);
    one.tell(nothing);
    expect([filesIn(folder), two.others()]).toEqual([[], nobody]);
  });

  it("is for this user alone", () => {
    const folder = join(tempDir(), "machine");
    share(folder).tell(running());
    const [name = ""] = filesIn(folder);
    expect([folder, join(folder, name)].map((path) => statSync(path).mode & 0o777)).toEqual([0o700, 0o600]);
  });

  it("does not count when it cannot be read as one, and is left alone", () => {
    const folder = tempDir();
    const others = [`${process.pid}-torn.json`, "notes.txt"];
    for (const name of others) writeFileSync(join(folder, name), "{");
    expect(share(folder).others()).toEqual(nobody);
    expect(filesIn(folder)).toEqual(others.sort());
  });
});

describe("the turn to start something", () => {
  // @spec INV-WF-065
  it("is one worker's at a time, until it has told what it holds now", () => {
    const folder = tempDir();
    const [one, two] = [share(folder), share(folder)];
    expect(one.takeTurn()).toEqual(nobody);
    expect(two.others().isDeciding).toBe(true);
    expect(two.takeTurn()).toBeUndefined();
    one.tell(running(3));
    expect(must(two.takeTurn(), "a turn").running).toMatchObject([{ sinceMs: 3 }]);
    two.tell(nothing);
    expect(one.takeTurn()).toEqual(nobody);
    // Also when nothing came of it.
    one.tell(running(3));
    expect(two.takeTurn()).toBeDefined();
  });

  it("is given up by a worker that waited for it in vain", () => {
    const folder = tempDir();
    const [one, two] = [share(folder), share(folder)];
    one.takeTurn();
    expect(two.takeTurn()).toBeUndefined();
    two.tell(nothing);
    one.tell(nothing);
    expect(filesIn(folder)).toEqual([]);
  });
});

describe("a worker that is gone", () => {
  // @spec INV-WF-068
  it("does not count from the moment its process has ended, and its files are removed", () => {
    const folder = tempDir();
    const { pid } = spawnSync(process.execPath, ["-e", "0"]);
    const left = JSON.stringify({ renewedAtMs: Date.now(), askedAtMs: 1, running: [{ sinceMs: 1, queues: [film] }], waiting: [] });
    for (const name of [`${pid}-dead.json`, `${pid}-dead.json.new`]) writeFileSync(join(folder, name), left);
    const one = share(folder);
    expect(one.takeTurn()).toEqual(nobody);
    one.tell(nothing);
    expect(filesIn(folder)).toEqual([]);
  });

  // @spec INV-WF-068
  it("does not count either once it has not renewed its file for a while, as when it hangs", async () => {
    const folder = tempDir();
    // It lives, but renews nothing: this test's own process, under a name no share has.
    const hangs = join(folder, `${process.pid}-hangs.json`);
    writeFileSync(hangs, JSON.stringify({ renewedAtMs: Date.now(), askedAtMs: 1, ...nothing, running: [{ sinceMs: 1, queues: [film] }] }));
    // Slow enough that one wait for a turn cannot take it for hanging already.
    const one = share(folder, { renewEveryMs: 50 });
    expect(one.takeTurn()).toBeUndefined();
    one.tell(nothing);
    // Whoever looks finds out, also with no task of its own.
    await vi.waitFor(() => expect(one.others()).toEqual(nobody), { interval: 5 });
    expect(filesIn(folder)).toEqual([]);
  });

  // @spec INV-WF-068
  it.each([
    ["every second, as one whose step waits does", 1_000],
    ["every three seconds, as one that asks for runs does", 3_000],
  ])("holds up a worker that looks %s for more than half a minute, and for a minute at most", (_, everyMs) => {
    const folder = tempDir();
    const hangs = `${process.pid}-hangs.json`;
    writeFileSync(join(folder, hangs), JSON.stringify({ renewedAtMs: Date.now(), ...running() }));
    vi.useFakeTimers({ toFake: ["performance"] });
    const one = share(folder);
    let heldUpMs = 0;
    while (one.others().running.length > 0 && heldUpMs < 120_000) {
      vi.advanceTimersByTime(everyMs);
      heldUpMs += everyMs;
    }
    // Less would take a worker for gone that is only slow to renew.
    expect(heldUpMs).toBeGreaterThan(30_000);
    expect(heldUpMs).toBeLessThanOrEqual(60_000);
    expect(filesIn(folder)).toEqual([]);
  });

  it("is not one that has the same task for long, for it renews its file", async () => {
    const folder = tempDir();
    const [one, two] = [share(folder, { renewEveryMs: 25 }), share(folder, { renewEveryMs: 25 })];
    two.tell(running(2));
    for (let n = 0; n < 10; n += 1) {
      await new Promise((resolve) => setTimeout(resolve, 26));
      expect(one.others().running).toMatchObject([{ sinceMs: 2 }]);
    }
  });
});

describe("a place that cannot be used", () => {
  // @spec INV-WF-068
  it("is told of once, and then each worker goes on as if it were alone", () => {
    const folder = join(tempDir(), "file");
    writeFileSync(folder, "not a folder");
    const troubles: Array<string> = [];
    const one = share(folder, { onTrouble: (message) => troubles.push(message) });
    for (let n = 0; n < 3; n += 1) {
      expect(one.others()).toEqual(nobody);
      expect(one.takeTurn()).toEqual(nobody);
      one.tell(running(n));
    }
    expect(troubles).toHaveLength(1);
    expect(troubles[0]).toContain(folder);
  });

  // @spec INV-WF-068
  it("counts for nothing while it can be read but not written, and is used again as soon as it can", () => {
    const folder = tempDir();
    const [one, two] = [share(folder), share(folder, { onTrouble: () => undefined })];
    one.tell(running(3));
    chmodSync(folder, 0o500);
    expect(two.takeTurn()).toEqual(nobody);
    two.tell(running(4));
    chmodSync(folder, 0o700);
    two.tell(running(4));
    expect(one.others().running).toMatchObject([{ sinceMs: 4 }]);
    expect(two.others().running).toMatchObject([{ sinceMs: 3 }]);
  });
});

describe("the folder", () => {
  it("is this user's own on this machine, unless a variable moves it", () => {
    expect(machineFolder({})).toBe(join(homedir(), ".local", "state", "factorify", "machine"));
    expect(machineFolder({ XDG_STATE_HOME: "/state" })).toBe("/state/factorify/machine");
    // The specification of XDG_STATE_HOME says to ignore a path that is not absolute.
    expect(machineFolder({ XDG_STATE_HOME: "state" })).toBe(machineFolder({}));
    expect(machineFolder({ XDG_STATE_HOME: "/state", FACTORIFY_MACHINE_DIR: "/elsewhere" })).toBe("/elsewhere");
  });

  it("holds one small file for each worker", () => {
    const folder = tempDir();
    share(folder).tell(running(1));
    const [name = ""] = filesIn(folder);
    expect(name).toMatch(new RegExp(`^${process.pid}-\\w+\\.json$`));
    expect(readFileSync(join(folder, name), "utf8").length).toBeLessThan(200);
  });
});
