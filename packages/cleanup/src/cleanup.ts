/**
 * The clean-ups of a machine, as ordinary workflows. Each one plans first, and its plan is written down before anything
 * is removed: what may go, and why the rest stays. Then its machine removes what the plan names, a batch at a time,
 * looking at each place again just before. The workflow itself decides nothing about files: its machine does.
 */
import { defineFactory, definePlugin, step, type StepContext, StepError, workflow } from "@factorify/sdk";
import { Duration, Effect } from "effect";
import { batchesOf, endOfDisk, endOfWorktrees } from "./bounds";
import {
  APPLY_STEP,
  Batch,
  CleanupEnd,
  DISK_CLEANUP_FACTORY_ID,
  DiskCleanupInput,
  DiskPlan,
  END_STEP,
  machineCapability,
  type Place,
  PLAN_STEP,
  type Worktree,
  WORKTREE_CLEANUP_FACTORY_ID,
  WorktreeCleanupInput,
  WorktreePlan,
} from "./plan";

/** A batch looks at each place again and removes it, which a slow disk makes take long. */
const LONGEST_BATCH = "30 minutes";

type Done<A> = Effect.Effect<A, StepError, StepContext>;

/** The machine a worker runs on, as its clean-ups use it. */
export interface CleanupHost {
  /** The machine's name, as its worker gives it. */
  readonly name: string;
  readonly planDisk: (input: DiskCleanupInput) => Done<DiskPlan>;
  /** Removes those of the plan's places that may still go. */
  readonly removeDisk: (plan: DiskPlan, places: ReadonlyArray<Place>, input: DiskCleanupInput) => Done<Batch>;
  readonly planWorktrees: (input: WorktreeCleanupInput) => Done<WorktreePlan>;
  readonly removeWorktrees: (plan: WorktreePlan, worktrees: ReadonlyArray<Worktree>, input: WorktreeCleanupInput) => Done<Batch>;
}

/** Work that only the machine of the clean-up may do. On any other the step fails, and goes to a worker that offers that machine. */
export const onMachine = <A>(hostOf: () => CleanupHost | undefined, name: string, work: (host: CleanupHost) => Done<A>): Done<A> =>
  Effect.suspend(() => {
    const host = hostOf();
    return host?.name === name
      ? work(host)
      : new StepError({ signature: "machine_missing", message: `This worker is not on the machine "${name}", whose clean-up this is`, needs: [machineCapability(name)] });
  });

/** The workflow of a clean-up of a machine's disk. `hostOf` is the machine its worker runs on. */
export const cleanDisk = (hostOf: () => CleanupHost | undefined) =>
  workflow(DISK_CLEANUP_FACTORY_ID, { version: 1, input: DiskCleanupInput, output: CleanupEnd }, (input) =>
    Effect.gen(function* () {
      const needs = [machineCapability(input.host)];
      // Longer than the machine may look, so that it plans with what it saw instead of being stopped.
      const plan = yield* step(PLAN_STEP, { needs, timeout: Duration.minutes(input.planMinutes + 5), success: DiskPlan }, onMachine(hostOf, input.host, (host) => host.planDisk(input)));
      const batches = input.apply && plan.refused === undefined ? batchesOf(plan.places) : [];
      const done: Array<Batch> = [];
      for (const [at, places] of batches.entries()) {
        done.push(yield* step(`${APPLY_STEP}${at + 1}`, { needs, timeout: LONGEST_BATCH, success: Batch }, onMachine(hostOf, input.host, (host) => host.removeDisk(plan, places, input))));
      }
      return yield* step(END_STEP, { needs, success: CleanupEnd }, Effect.succeed(endOfDisk(input, plan, done)));
    }),
  );

/** The workflow of a clean-up of the merged git worktrees of a machine. */
export const cleanWorktrees = (hostOf: () => CleanupHost | undefined) =>
  workflow(WORKTREE_CLEANUP_FACTORY_ID, { version: 1, input: WorktreeCleanupInput, output: CleanupEnd }, (input) =>
    Effect.gen(function* () {
      const needs = [machineCapability(input.host)];
      const plan = yield* step(PLAN_STEP, { needs, timeout: Duration.minutes(input.planMinutes + 5), success: WorktreePlan }, onMachine(hostOf, input.host, (host) => host.planWorktrees(input)));
      const batches = input.apply && plan.refused === undefined ? batchesOf(plan.worktrees) : [];
      const done: Array<Batch> = [];
      for (const [at, worktrees] of batches.entries()) {
        done.push(yield* step(`${APPLY_STEP}${at + 1}`, { needs, timeout: LONGEST_BATCH, success: Batch }, onMachine(hostOf, input.host, (host) => host.removeWorktrees(plan, worktrees, input))));
      }
      return yield* step(END_STEP, { needs, success: CleanupEnd }, Effect.succeed(endOfWorktrees(input, plan, done)));
    }),
  );

const ours = { outputType: "application/json", approvalMode: "auto_approve", rubric: { passMark: 0, criteria: [] }, arms: [] } as const;

/** The factories of clean-ups. They have no arms, so their runs count for no bandit, and nobody reviews them. */
export const cleanupPlugin = definePlugin({
  id: "factorify-cleanup",
  name: "Factorify clean-up",
  factories: [
    defineFactory({ id: DISK_CLEANUP_FACTORY_ID, name: "Disk clean-ups", workflow: cleanDisk(() => undefined), ...ours }),
    defineFactory({ id: WORKTREE_CLEANUP_FACTORY_ID, name: "Worktree clean-ups", workflow: cleanWorktrees(() => undefined), ...ours }),
  ],
});
