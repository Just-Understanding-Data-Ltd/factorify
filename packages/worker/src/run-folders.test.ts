import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { clearRunFolders, freeGbOf, runFoldersIn, UNADVISED } from "./run-folders";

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
    expect(freeGbOf(join(root, "not", "made", "yet"))).toBe(freeGbOf(root));
    expect(freeGbOf(root)).toBeGreaterThan(0);
  });
});
