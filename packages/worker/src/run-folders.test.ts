import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { clearRunFolders, freeGbOf, runFoldersIn, sweepIdleFolders, UNADVISED } from "./run-folders";

/** A root with a folder for each of these runs, each with a file in it. */
const rootWith = (...runs: ReadonlyArray<string>) => {
  const root = join(tempDir(), "runs");
  for (const run of runs) {
    mkdirSync(join(root, run, "stages"), { recursive: true });
    writeFileSync(join(root, run, "stages", "draft.md"), run);
  }
  return root;
};
const left = (root: string) => readdirSync(root).sort();

describe("clearing the working folders of runs", () => {
  // @spec INV-WF-176
  it.effect("removes the folders the control plane names, and no other", () => Effect.gen(function* () {
    const root = rootWith("run_over", "run_waiting", "run_open");
    const removed = yield* clearRunFolders({ root, advice: { ...UNADVISED, remove: ["run_over", "run_waiting"] }, inUse: () => false, freeGb: () => 500 });
    expect(removed).toEqual(["run_over", "run_waiting"]);
    expect(left(root)).toEqual(["run_open"]);
  }));

  // @spec INV-WF-176
  it.effect("keeps the folder of a run that this worker is carrying out, whatever the control plane says", () => Effect.gen(function* () {
    const root = rootWith("run_taken_up_again", "run_over");
    const removed = yield* clearRunFolders({ root, advice: { ...UNADVISED, remove: ["run_taken_up_again", "run_over"] }, inUse: (run) => run === "run_taken_up_again", freeGb: () => 500 });
    expect(removed).toEqual(["run_over"]);
    expect(left(root)).toEqual(["run_taken_up_again"]);
  }));

  // @spec INV-WF-176
  it.effect("touches nothing that is not one of its own run folders", () => Effect.gen(function* () {
    const root = rootWith("run_over");
    const outside = join(root, "..", "elsewhere");
    mkdirSync(outside);
    writeFileSync(join(root, "notes.txt"), "a file, not a folder");
    const removed = yield* clearRunFolders({ root, advice: { ...UNADVISED, remove: ["../elsewhere", "..", ".", "", "notes.txt", "run_gone_already", "run_over/stages"] }, inUse: () => false, freeGb: () => 500 });
    expect(removed).toEqual([]);
    expect(left(root)).toEqual(["notes.txt", "run_over"]);
    expect(existsSync(outside)).toBe(true);
  }));

  // @spec INV-WF-184
  it.effect("gives every folder another name before it deletes the first, so that none is taken up again while the others go", () => Effect.gen(function* () {
    const root = rootWith("run_a", "run_b");
    let aside = -1;
    // The worker asks this of the second folder when it comes to it.
    const inUse = (run: string) => {
      if (run === "run_b") aside = readdirSync(root).filter((name) => name.startsWith(".going-")).length;
      return false;
    };
    expect(yield* clearRunFolders({ root, advice: { ...UNADVISED, remove: ["run_a", "run_b"] }, inUse, freeGb: () => 500 })).toEqual(["run_a", "run_b"]);
    expect(aside).toBe(1);
    expect(left(root)).toEqual([]);
  }));

  // @spec INV-WF-177
  it.effect("makes room folder by folder, in the order it was given, and stops as soon as enough is free", () => Effect.gen(function* () {
    const root = rootWith("run_oldest", "run_older", "run_newest");
    // Each folder that goes frees 10 GB.
    const freeGb = () => 80 + 10 * (3 - runFoldersIn(root).length);
    const removed = yield* clearRunFolders({ root, advice: { ...UNADVISED, toMakeRoom: ["run_oldest", "run_older", "run_newest"], lowFreeGb: 100 }, inUse: () => false, freeGb });
    expect(removed).toEqual(["run_oldest", "run_older"]);
    expect(left(root)).toEqual(["run_newest"]);
  }));

  it.effect("finishes what a pass that was cut short left half removed, and does not take it for a run", () => Effect.gen(function* () {
    const root = rootWith("run_open", ".going-123-1-run_old");
    expect(runFoldersIn(root)).toEqual(["run_open"]);
    yield* clearRunFolders({ root, advice: UNADVISED, inUse: () => false, freeGb: () => 500 });
    expect(left(root)).toEqual(["run_open"]);
  }));

  it("reads the free disk of a folder that is not made yet from the one above it", () => {
    const root = tempDir();
    // Other work on the machine writes between the two readings, so they agree to a tenth of a gigabyte and no closer.
    expect(freeGbOf(join(root, "not", "made", "yet"))).toBeCloseTo(freeGbOf(root), 1);
    expect(freeGbOf(root)).toBeGreaterThan(0);
  });
});

describe("folders that nothing has touched for long", () => {
  const DAY = 24 * 3600 * 1000;
  /** A folder with a file in it that was last written to so many days ago. */
  const untouchedFor = (days: number, root: string, ...path: ReadonlyArray<string>) => {
    const folder = join(root, ...path);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "draft.md"), "a draft");
    const then = new Date(Date.now() - days * DAY);
    // Making a folder in another touches that one, so each of them is given its time, from the innermost outwards.
    const folders = path.map((_, depth) => join(root, ...path.slice(0, path.length - depth)));
    for (const each of [join(folder, "draft.md"), ...folders]) utimesSync(each, then, then);
  };

  // @spec INV-WF-183
  it("go by the days of this worker's control plane when they are of its own runs, and by a week when they are another's", () => {
    const shared = join(tempDir(), "workspaces");
    const own = join(shared, "this-plane");
    untouchedFor(4, own, "run_idle");
    untouchedFor(1, own, "run_recent");
    untouchedFor(4, shared, "another-plane", "run_of_its_own");
    untouchedFor(8, shared, "a-plane-that-left", "run_forgotten");

    const removed = sweepIdleFolders({ own, shared, idleDays: 3, now: Date.now() });
    expect(removed.map((path) => path.replace(`${shared}/`, "")).sort()).toEqual(["a-plane-that-left", "this-plane/run_idle"]);
    expect(left(own)).toEqual(["run_recent"]);
    expect(left(join(shared, "another-plane"))).toEqual(["run_of_its_own"]);
  });

  // @spec INV-WF-183
  it("leave another control plane's folders for as long as this one keeps its own, when that is longer than a week", () => {
    const shared = join(tempDir(), "workspaces");
    untouchedFor(8, shared, "another-plane", "run_of_its_own");
    expect(sweepIdleFolders({ own: join(shared, "this-plane"), shared, idleDays: 30, now: Date.now() })).toEqual([]);
  });
});
