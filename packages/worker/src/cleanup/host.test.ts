/** The machine of a worker in its clean-ups: the program beside it looks and removes, in temporary folders only. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import type { DiskCleanupInput, PathRule, Worktree, WorktreeCleanupInput } from "@factorify/cleanup";
import { StepContext, StepError } from "@factorify/sdk";
import { tempDir, writeFiles } from "@factorify/testing/testing";
import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";
import { cleanupHost, type CleanupHostOptions, RUN_FOLDERS } from "./host";

const MINUTE = 60_000;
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

/**
 * A machine in a temporary folder, on which the runs named in `settled` are over and every other one still runs. What
 * the control plane says of the clean-up is in `standing`: whether it may remove, the fingerprints of the rules that
 * stand, and how far its clock is ahead of the machine's.
 */
const machineIn = (settled: ReadonlyArray<string>, over: Partial<CleanupHostOptions> = {}) => {
  const root = tempDir();
  const workspaces = join(root, "workspaces");
  const runFolders = join(workspaces, "this-control-plane");
  const machineFolder = join(root, "machine");
  mkdirSync(runFolders, { recursive: true });
  const asked: Array<ReadonlyArray<string>> = [];
  const standing: { mayRemove: boolean; rules: ReadonlyArray<string>; aheadMs: number } = { mayRemove: true, rules: ["f-1", "f-runs", "w-1"], aheadMs: 0 };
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
    checkRemoval: () => Effect.map(Clock.currentTimeMillis, (nowMs) => ({ mayRemove: standing.mayRemove, rules: standing.rules, nowMs: nowMs + standing.aheadMs })),
    program,
    ...over,
  });
  return { root, runFolders, machineFolder, host, asked, standing };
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
  runFolders: { unchangedDays: 7, unchangedDaysWhenLow: 1, fingerprint: "f-runs" },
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

  // @spec INV-CLEAN-018
  it.effect(
    "removes nothing more once remove no longer lets it, and keeps what a rule that changed or went since it started planned",
    () =>
      Effect.gen(function* () {
        const machine = machineIn(["run_done"]);
        writeFiles(machine.runFolders, { "run_done/out.txt": "a" });
        const scratch = join(machine.root, "scratch");
        writeFiles(scratch, { "old/a.bin": "x" });
        yield* tenDaysOn;
        const input = inputOf([ruleOf(scratch)]);
        const plan = yield* machine.host.planDisk(input).pipe(asStep);
        expect(plan.places).toHaveLength(2);

        machine.standing.mayRemove = false;
        const notAllowed = yield* machine.host.removeDisk(plan, plan.places, input).pipe(asStep);
        expect(notAllowed.removed.count).toBe(0);
        expect(keptFor(notAllowed.kept)).toEqual({ not_allowed: 2 });

        machine.standing.mayRemove = true;
        machine.standing.rules = ["f-runs"];
        const changed = yield* machine.host.removeDisk(plan, plan.places, input).pipe(asStep);
        expect(changed.removed.count).toBe(1);
        expect(keptFor(changed.kept)).toEqual({ changed: 1 });
        expect(existsSync(join(machine.runFolders, "run_done"))).toBe(false);
        expect(existsSync(join(scratch, "old/a.bin"))).toBe(true);

        // So it is with worktrees, which stay before git is asked anything.
        const worktree: Worktree = { repo: "/srv/app", path: "/srv/app-worktrees/done", branch: "done", head: "abc", mergedBy: "tip" };
        const worktrees: WorktreeCleanupInput = {
          host: "builder",
          trigger: "asked",
          apply: true,
          repos: [{ repo: "/srv/app", remote: "origin", defaultBranch: "", mergedBy: ["tip"], fetch: false, minAgeHours: 24, unchangedDays: 3, ignoredMayGo: [], inside: [], fingerprint: "w-1", firstLook: false }],
          planMinutes: 5,
        };
        const worktreePlan = { machineId: plan.machineId, at: plan.at, rules: [], kept: [], worktrees: [worktree], removable: { count: 1, bytes: 0 } };
        machine.standing.mayRemove = false;
        expect(keptFor((yield* machine.host.removeWorktrees(worktreePlan, [worktree], worktrees).pipe(asStep)).kept)).toEqual({ not_allowed: 1 });
        machine.standing.mayRemove = true;
        expect(keptFor((yield* machine.host.removeWorktrees(worktreePlan, [worktree], worktrees).pipe(asStep)).kept)).toEqual({ changed: 1 });
      }),
    60_000,
  );

  // @spec INV-CLEAN-023
  it.effect(
    "neither plans nor removes while the clock of the machine is more than ten minutes off the control plane's",
    () =>
      Effect.gen(function* () {
        const machine = machineIn(["run_done"]);
        writeFiles(machine.runFolders, { "run_done/out.txt": "a" });
        yield* tenDaysOn;
        const input = inputOf([]);
        machine.standing.aheadMs = 9 * MINUTE;
        const plan = yield* machine.host.planDisk(input).pipe(asStep);
        expect(plan.places).toHaveLength(1);

        machine.standing.aheadMs = -11 * MINUTE;
        const refused = yield* machine.host.planDisk(input).pipe(asStep);
        expect(refused).toMatchObject({ places: [], refused: { code: "clock_skew" } });
        expect(refused.refused?.message).toContain("11 minutes ahead of");
        const failure = yield* Effect.flip(machine.host.removeDisk(plan, plan.places, input).pipe(asStep));
        expect(failure.signature).toBe("clock_skew");
        expect(existsSync(join(machine.runFolders, "run_done/out.txt"))).toBe(true);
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
