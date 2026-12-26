/** What a clean-up of a machine does, with a test that plays the machine. */
import { describe, expect, it } from "@effect/vitest";
import { StepContext, StepError } from "@factorify/sdk";
import { testWorkflow } from "@factorify/sdk/testing";
import { Effect } from "effect";
import { cleanDisk, cleanupPlugin, type CleanupHost, cleanWorktrees, onMachine } from "./cleanup";
import type { DiskCleanupInput, DiskPlan, Place, Worktree, WorktreeCleanupInput, WorktreePlan } from "./plan";

const GB = 1024 ** 3;
const input: DiskCleanupInput = {
  host: "builder",
  trigger: "schedule",
  apply: true,
  pass: 1,
  space: { minFreeGb: 50, minFreePct: 10, targetFreeGb: 100, targetFreePct: 20 },
  runFolders: { unchangedDays: 7, unchangedDaysWhenLow: 1, fingerprint: "f-runs" },
  paths: [],
  planMinutes: 15,
  entriesPerPlace: 1_000_000,
};
const place = (at: number): Place => ({ rule: "run-folders", path: `/tmp/runs/run_${at}`, bytes: GB, newestMs: at, dev: "1", ino: String(at), onlyBecauseLow: false });
const planOf = (count: number, over: Partial<DiskPlan> = {}): DiskPlan => ({
  machineId: "m-1",
  at: "2026-12-26T10:00:00.000Z",
  disk: { freeBytes: 40 * GB, totalBytes: 1000 * GB },
  low: true,
  rules: [{ rule: "run-folders", root: "/tmp/runs", firstLook: false, seen: { count: count + 1, bytes: (count + 1) * GB }, removable: { count, bytes: count * GB } }],
  kept: [{ reason: "open", count: 1, bytes: GB, examples: ["/tmp/runs/run_open"] }],
  places: Array.from({ length: count }, (_, at) => place(at)),
  removable: { count, bytes: count * GB },
  ...over,
});

/** A step of a clean-up, for work that is done outside a run. */
const asStep = Effect.provideService(StepContext, {
  runId: "run_disk_1",
  step: "apply-1",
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

/** A machine that plans what it is told and notes what it is asked to remove. */
const machine = (plan: DiskPlan, worktreePlan?: WorktreePlan) => {
  const removed: Array<ReadonlyArray<string>> = [];
  const host: CleanupHost = {
    name: "builder",
    planDisk: () => Effect.succeed(plan),
    removeDisk: (_plan, places) =>
      Effect.sync(() => {
        removed.push(places.map(({ path }) => path));
        return { removed: { count: places.length, bytes: places.length * GB }, kept: [], failed: [], failedInAll: 0, freeBytesAfter: (40 + removed.flat().length) * GB };
      }),
    planWorktrees: () => (worktreePlan ? Effect.succeed(worktreePlan) : new StepError({ signature: "no_plan", message: "no worktrees here" })),
    removeWorktrees: (_plan, worktrees) =>
      Effect.sync(() => {
        removed.push(worktrees.map(({ path }) => path));
        return { removed: { count: worktrees.length, bytes: 0 }, kept: [], failed: [], failedInAll: 0, freeBytesAfter: null };
      }),
  };
  return { host, removed };
};

describe("a clean-up of a disk", () => {
  // @spec INV-CLEAN-020
  it.effect("writes down its plan before it removes anything, then removes only what the plan names, a batch at a time", () =>
    Effect.gen(function* () {
      const { host, removed } = machine(planOf(150));
      const run = yield* testWorkflow(cleanDisk(() => host), { input });
      const state = run.state();
      expect(run.entries().map(({ name }) => name)).toEqual(["plan", "apply-1", "apply-2", "end"]);
      expect(removed.map((batch) => batch.length)).toEqual([100, 50]);
      expect(removed.flat()).toEqual(planOf(150).places.map(({ path }) => path));
      expect(state).toMatchObject({
        status: "finished",
        value: { host: "builder", applied: true, planned: { count: 150 }, removed: { count: 150, bytes: 150 * GB }, freeBytesBefore: 40 * GB, freeBytesAfter: 190 * GB, firstLook: [] },
      });
    }),
  );

  // @spec INV-CLEAN-020
  it.effect("only says what it would remove when it may not remove, or when its plan was refused", () =>
    Effect.gen(function* () {
      for (const [given, plan] of [
        [{ ...input, apply: false }, planOf(3)],
        [input, planOf(3, { refused: { code: "open_files_unknown", message: "lsof could not list the open files" } })],
      ] as const) {
        const { host, removed } = machine(plan);
        const run = yield* testWorkflow(cleanDisk(() => host), { input: given });
        expect(run.entries().map(({ name }) => name)).toEqual(["plan", "end"]);
        expect(removed).toEqual([]);
        expect(run.state()).toMatchObject({ status: "finished", value: { applied: false, planned: { count: 3 }, removed: { count: 0 } } });
      }
    }),
  );

  // @spec INV-CLEAN-020
  it.effect("is done on its own machine only: on any other its step fails without removing, and names the machine it needs", () =>
    Effect.gen(function* () {
      const elsewhere = machine(planOf(3));
      for (const hostOf of [() => ({ ...elsewhere.host, name: "laptop" }), () => undefined]) {
        const failure = yield* Effect.flip(onMachine(hostOf, "builder", (host) => host.removeDisk(planOf(3), planOf(3).places, input)));
        expect(failure).toMatchObject({ signature: "machine_missing", needs: ["machine:builder"] });
      }
      expect(elsewhere.removed).toEqual([]);
    }).pipe(asStep),
  );
});

describe("a clean-up of worktrees", () => {
  const worktree = (name: string): Worktree => ({ repo: "/src/app", path: `/src/app-worktrees/${name}`, branch: name, head: "abc", mergedBy: "tip" });
  const worktreeInput: WorktreeCleanupInput = { host: "builder", trigger: "asked", apply: true, repos: [], planMinutes: 15 };
  const worktreePlan: WorktreePlan = {
    machineId: "m-1",
    at: "2026-12-26T10:00:00.000Z",
    rules: [{ rule: "/src/app", root: "/src/app", firstLook: false, seen: { count: 3, bytes: 0 }, removable: { count: 2, bytes: 0 } }],
    kept: [{ reason: "dirty", count: 1, bytes: 0, examples: ["/src/app-worktrees/wip"] }],
    worktrees: [worktree("done"), worktree("merged")],
    removable: { count: 2, bytes: 0 },
  };

  // @spec INV-CLEAN-020
  it.effect("plans first and removes only the worktrees that the plan names", () =>
    Effect.gen(function* () {
      const { host, removed } = machine(planOf(0), worktreePlan);
      const run = yield* testWorkflow(cleanWorktrees(() => host), { input: worktreeInput });
      expect(run.entries().map(({ name }) => name)).toEqual(["plan", "apply-1", "end"]);
      expect(removed).toEqual([["/src/app-worktrees/done", "/src/app-worktrees/merged"]]);
      expect(run.state()).toMatchObject({ status: "finished", value: { applied: true, planned: { count: 2 }, removed: { count: 2 }, kept: [{ reason: "dirty", count: 1 }] } });
    }),
  );
});

it("is a factory of Factorify's own, which nobody reviews and no bandit learns from", () => {
  expect(cleanupPlugin.factories.map(({ id, approvalMode, workflow }) => ({ id, approvalMode, workflow: workflow.name }))).toEqual([
    { id: "factorify-disk-cleanup", approvalMode: "auto_approve", workflow: "factorify-disk-cleanup" },
    { id: "factorify-worktree-cleanup", approvalMode: "auto_approve", workflow: "factorify-worktree-cleanup" },
  ]);
  expect(cleanupPlugin.rubrics.map(({ passThreshold }) => passThreshold)).toEqual([0, 0]);
});
