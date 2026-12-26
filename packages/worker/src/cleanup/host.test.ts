/** The machine of a worker in its clean-ups: the program beside it looks and removes, in temporary folders only. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import type { DiskCleanupInput, PathRule } from "@factorify/cleanup";
import { StepContext, StepError } from "@factorify/sdk";
import { tempDir, writeFiles } from "@factorify/testing/testing";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { cleanupHost, type CleanupHostOptions, RUN_FOLDERS } from "./host";

const DAY = 86_400_000;
/** Node runs the program as it is, as it does beside a worker that runs from its source. */
const program = { bin: process.execPath, args: [fileURLToPath(new URL("./inspect.ts", import.meta.url))] };
/** Linux allows no process id above this, so no process has it. */
const NO_PROCESS = 4_194_305;

const asStep = Effect.provideService(StepContext, {
  runId: "run_disk_1",
  step: "plan",
  attempt: 1,
  arm: {},
  idempotencyKey: "k",
  startedBefore: false,
  feedback: undefined,
  addCost: () => Effect.void,
  publishRef: (ref) => Effect.succeed(ref),
  tools: {
    folder: "",
    askAgent: () => Effect.die("not asked"),
    runCommand: () => Effect.die("not asked"),
    generateMedia: () => Effect.die("not asked"),
    publishFile: () => Effect.die("not asked"),
  },
});

/** A machine in a temporary folder, on which the runs named in `settled` are over and every other one still runs. */
const machineIn = (settled: ReadonlyArray<string>, over: Partial<CleanupHostOptions> = {}) => {
  const root = tempDir();
  const workspaces = join(root, "workspaces");
  const runFolders = join(workspaces, "this-control-plane");
  const machineFolder = join(root, "machine");
  mkdirSync(runFolders, { recursive: true });
  const asked: Array<ReadonlyArray<string>> = [];
  const host = cleanupHost({
    name: "builder",
    runFolders,
    workspaces,
    ownFolders: [workspaces, machineFolder],
    machineFolder,
    settledRuns: (_held, runIds) => {
      asked.push(runIds);
      return Effect.succeed(runIds.filter((runId) => settled.includes(runId)));
    },
    program,
    ...over,
  });
  return { root, runFolders, machineFolder, host, asked };
};

const ruleOf = (root: string, over: Partial<PathRule> = {}): PathRule => ({
  name: "scratch",
  root,
  unitDepth: 1,
  names: ["*"],
  unchangedDays: 7,
  unchangedDaysWhenLow: null,
  keepMarkers: [],
  fingerprint: "f-1",
  firstLook: false,
  ...over,
});

const inputOf = (paths: ReadonlyArray<PathRule>, over: Partial<DiskCleanupInput> = {}): DiskCleanupInput => ({
  host: "builder",
  trigger: "asked",
  apply: true,
  pass: 1,
  space: { minFreeGb: 0, minFreePct: 10, targetFreeGb: 100, targetFreePct: 20 },
  runFolders: { unchangedDays: 7, unchangedDaysWhenLow: 1 },
  paths,
  planMinutes: 5,
  entriesPerPlace: 100_000,
  ...over,
});

/** As if ten days had passed since the files were written, since a test cannot make a file older. */
const tenDaysOn = TestClock.setTime(Date.now() + 10 * DAY);

const keptFor = (kept: ReadonlyArray<{ readonly reason: string; readonly count: number }>) => Object.fromEntries(kept.map(({ reason, count }) => [reason, count]));

describe("the clean-up of a worker's machine", () => {
  // @spec INV-CLEAN-011
  it.effect(
    "plans what may go, keeps the folders of runs that are not over, and removes only what the plan names",
    () =>
      Effect.gen(function* () {
        const settled = ["run_done", "run_unknown_here"];
        const machine = machineIn(settled);
        writeFiles(machine.runFolders, { "run_done/out.txt": "a", "run_going/out.txt": "b", "run_unknown_here/out.txt": "c" });
        const scratch = join(machine.root, "scratch");
        writeFiles(scratch, { "old/a.bin": "x", "kept/KEEP": "" });
        yield* tenDaysOn;
        const input = inputOf([ruleOf(scratch)]);

        const plan = yield* machine.host.planDisk(input).pipe(asStep);

        expect(plan.places.map(({ path }) => path).sort()).toEqual([join(machine.runFolders, "run_done"), join(machine.runFolders, "run_unknown_here"), join(scratch, "old")].sort());
        expect(keptFor(plan.kept)).toMatchObject({ run_open: 1, keep_marker: 1 });
        expect(plan.rules.map(({ rule }) => rule)).toContain(RUN_FOLDERS);
        expect(machine.asked.flat().sort()).toEqual(["run_done", "run_going", "run_unknown_here"]);
        // Nothing went while it planned.
        expect(existsSync(join(machine.runFolders, "run_done"))).toBe(true);

        const batch = yield* machine.host.removeDisk(plan, plan.places, input).pipe(asStep);

        expect(batch.removed.count).toBe(3);
        expect(existsSync(join(machine.runFolders, "run_done"))).toBe(false);
        expect(existsSync(join(scratch, "old"))).toBe(false);
        expect(existsSync(join(machine.runFolders, "run_going/out.txt"))).toBe(true);
        expect(existsSync(join(scratch, "kept/KEEP"))).toBe(true);
      }),
    60_000,
  );

  // @spec INV-CLEAN-011
  it.effect(
    "keeps a folder whose run started again since the plan",
    () =>
      Effect.gen(function* () {
        const settled = ["run_done"];
        const machine = machineIn(settled);
        writeFiles(machine.runFolders, { "run_done/out.txt": "a" });
        yield* tenDaysOn;
        const input = inputOf([]);
        const plan = yield* machine.host.planDisk(input).pipe(asStep);
        expect(plan.places).toHaveLength(1);
        settled.pop();

        const batch = yield* machine.host.removeDisk(plan, plan.places, input).pipe(asStep);

        expect(batch.removed.count).toBe(0);
        expect(keptFor(batch.kept)).toEqual({ run_open: 1 });
        expect(existsSync(join(machine.runFolders, "run_done/out.txt"))).toBe(true);
      }),
    60_000,
  );

  // @spec INV-CLEAN-011
  it.effect(
    "asks about the folders of runs no more than 2,000 at a time, as many as the control plane takes",
    () =>
      Effect.gen(function* () {
        const machine = machineIn([], {
          settledRuns: (_held, runIds) =>
            runIds.length > 2000
              ? Effect.fail(new StepError({ signature: "control_plane_unreachable", message: "runIds: Expected an array of at most 2000 items" }))
              : Effect.sync(() => {
                  machine.asked.push(runIds);
                  return runIds;
                }),
        });
        for (let at = 0; at <= 2000; at += 1) mkdirSync(join(machine.runFolders, `run_${at}`));
        yield* tenDaysOn;

        const plan = yield* machine.host.planDisk(inputOf([])).pipe(asStep);

        expect(machine.asked.map((runIds) => runIds.length)).toEqual([2000, 1]);
        expect(plan.places).toHaveLength(500);
        expect(keptFor(plan.kept)).toMatchObject({ over_limit: 1501 });
      }),
    60_000,
  );

  // @spec INV-CLEAN-012
  it.effect(
    "lets the folders of finished runs go sooner while space is low, and never those of other control planes",
    () =>
      Effect.gen(function* () {
        const machine = machineIn(["run_done"]);
        writeFiles(machine.runFolders, { "run_done/out.txt": "a" });
        writeFiles(join(machine.root, "workspaces", "other-control-plane"), { "run_x/out.txt": "b" });
        yield* TestClock.setTime(Date.now() + 2 * DAY);
        // Any disk that is not empty is short of space by these.
        const low = { minFreeGb: 1e9, minFreePct: 100, targetFreeGb: 1e9, targetFreePct: 100 };

        const plan = yield* machine.host.planDisk(inputOf([], { space: low })).pipe(asStep);

        expect(plan.low).toBe(true);
        expect(plan.places.map(({ path }) => path)).toEqual([join(machine.runFolders, "run_done")]);
        // Whether the runs of another control plane are over cannot be asked, so they wait as long as ever.
        expect(keptFor(plan.kept)).toMatchObject({ recent: 1 });
        expect((yield* machine.host.planDisk(inputOf([])).pipe(asStep)).places).toEqual([]);
      }),
    60_000,
  );

  // @spec INV-CLEAN-017
  it.effect(
    "only plans with a rule that is new, so that a person sees what it would remove first",
    () =>
      Effect.gen(function* () {
        const machine = machineIn([]);
        const scratch = join(machine.root, "scratch");
        writeFiles(scratch, { "old/a.bin": "x" });
        yield* tenDaysOn;

        const plan = yield* machine.host.planDisk(inputOf([ruleOf(scratch, { firstLook: true })])).pipe(asStep);

        expect(plan.places).toEqual([]);
        expect(keptFor(plan.kept)).toMatchObject({ first_look: 1 });
        expect(plan.rules.find(({ rule }) => rule === "scratch")?.firstLook).toBe(true);
        expect(existsSync(join(scratch, "old"))).toBe(true);
      }),
    60_000,
  );

  // @spec INV-CLEAN-016
  it.effect(
    "removes nothing of a plan that another machine of the same name made",
    () =>
      Effect.gen(function* () {
        const machine = machineIn([]);
        const scratch = join(machine.root, "scratch");
        writeFiles(scratch, { "old/a.bin": "x" });
        yield* tenDaysOn;
        const input = inputOf([ruleOf(scratch)]);
        const plan = yield* machine.host.planDisk(input).pipe(asStep);
        expect(readFileSync(join(machine.machineFolder, "cleanup-machine-id"), "utf8")).toBe(plan.machineId);

        const failure = yield* Effect.flip(machine.host.removeDisk({ ...plan, machineId: "another-machine" }, plan.places, input).pipe(asStep));

        expect(failure.signature).toBe("plan_elsewhere");
        expect(existsSync(join(scratch, "old/a.bin"))).toBe(true);
      }),
    60_000,
  );

  // @spec INV-CLEAN-016
  it.effect(
    "lets one clean-up at a time work on a machine, and takes over the lock of one that died",
    () =>
      Effect.gen(function* () {
        const machine = machineIn([]);
        const lock = join(machine.machineFolder, "cleanup.lock");
        mkdirSync(lock, { recursive: true });
        writeFileSync(join(lock, "owner"), String(process.pid));

        const busy = yield* Effect.flip(machine.host.planDisk(inputOf([])).pipe(asStep));
        expect(busy.signature).toBe("machine_busy");
        expect(busy.retryable).toBe(true);

        writeFileSync(join(lock, "owner"), String(NO_PROCESS));
        const plan = yield* machine.host.planDisk(inputOf([])).pipe(asStep);
        expect(plan.places).toEqual([]);
        // It lets go of the lock when it is done.
        expect(existsSync(lock)).toBe(false);
      }),
    60_000,
  );
});
