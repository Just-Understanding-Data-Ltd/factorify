/** The clean-ups that the control plane starts by itself, and what it writes down once one has ended. */
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { cancelRun } from "../../features/runs/run-control";
import { listAlerts } from "../../features/studio/use-cases";
import { later, reopen, t, useWorkflowTest } from "../run-workflow/testing";
import { builder, carryOut, disks, GB, HOUR, MINUTE, REMOVED_THREE, settings, sweep, underWay, worktrees, WORKTREES } from "./testing";

useWorkflowTest();

const told = () =>
  listAlerts.run(t.deps, {}).pipe(Effect.map(({ alerts }) => alerts.map(({ title, detail, needs_you }) => ({ title, detail, needsYou: needs_you === 1 }))));

describe("the clean-ups of a machine", () => {
  // @spec INV-CLEAN-013
  it.effect("start on their schedule, sooner while space is low, and one at a time", () => Effect.gen(function* () {
    yield* builder(500);
    yield* sweep();
    expect(disks()).toEqual([{ trigger: "schedule", pass: 1, apply: true, status: "queued" }]);

    // Space is low now, but the first is still under way.
    yield* builder(20);
    later(2 * HOUR);
    yield* sweep();
    expect(disks()).toHaveLength(1);
    yield* carryOut();
    yield* sweep();
    expect(disks()).toEqual([
      { trigger: "low_space", pass: 1, apply: true, status: "queued" },
      { trigger: "schedule", pass: 1, apply: true, status: "passed" },
    ]);
    yield* carryOut();
    later(30 * MINUTE);
    yield* sweep();
    expect(disks()).toHaveLength(2);
    later(30 * MINUTE);
    yield* sweep();
    expect(disks()[0]).toEqual({ trigger: "low_space", pass: 2, apply: true, status: "queued" });
  }));

  // @spec INV-CLEAN-013
  it.effect("stop coming sooner after low_space_passes in a row, and never do while nothing may be removed", () => Effect.gen(function* () {
    yield* reopen(settings({ lowSpacePasses: 2 }));
    yield* builder(20);
    for (const _pass of [1, 2]) {
      yield* sweep();
      yield* carryOut();
      later(HOUR);
    }
    yield* sweep();
    expect(disks().map(({ trigger, pass }) => `${trigger} ${pass}`)).toEqual(["low_space 2", "low_space 1"]);
    later(5 * HOUR);
    yield* sweep();
    expect(disks()[0]).toEqual({ trigger: "schedule", pass: 1, apply: true, status: "queued" });

    for (const remove of ["never", "when_asked"] as const) {
      yield* reopen(settings({ remove }));
      yield* builder(20);
      yield* sweep();
      expect(disks()).toEqual([{ trigger: "schedule", pass: 1, apply: false, status: "queued" }]);
      yield* carryOut();
      later(HOUR);
      yield* sweep();
      expect(disks()).toHaveLength(1);
    }
  }));

  // @spec INV-CLEAN-013
  it.effect("hold a disk that its worker could not measure to the schedule alone, and are not held back by a clock that was ahead", () => Effect.gen(function* () {
    yield* builder(undefined);
    yield* sweep();
    yield* carryOut();
    later(HOUR);
    yield* sweep();
    expect(disks()).toHaveLength(1);
    later(5 * HOUR);
    yield* sweep();
    yield* carryOut();
    // The clock goes back, so the last clean-up is dated later than now.
    later(-3 * HOUR);
    yield* sweep();
    expect(disks()).toHaveLength(3);
  }));

  // @spec INV-CLEAN-013
  it.effect("clean up the worktrees of a machine that a rule holds for, once its disk is not being cleaned up", () => Effect.gen(function* () {
    yield* builder(500);
    yield* sweep();
    yield* carryOut();
    yield* sweep();
    expect(worktrees()).toEqual([]);

    yield* reopen(settings({}, { cleanupWorktrees: [WORKTREES] }));
    yield* builder(500);
    yield* sweep();
    expect(worktrees()).toEqual([]);
    yield* carryOut();
    yield* sweep();
    expect(worktrees()).toEqual([{ trigger: "schedule", apply: true, status: "queued" }]);
    yield* carryOut();
    // The disk is due again by then, and goes first.
    later(23 * HOUR);
    yield* sweep();
    yield* carryOut();
    yield* sweep();
    expect(worktrees()).toHaveLength(1);
    later(HOUR);
    yield* sweep();
    expect(worktrees()).toHaveLength(2);
  }));
});

describe("a clean-up that ended", () => {
  // @spec INV-CLEAN-014
  it.effect("is written down once, with what it came to, and a person is told only of what needs them", () => Effect.gen(function* () {
    yield* builder(500);
    yield* sweep();
    const removed = yield* carryOut();
    yield* sweep();
    yield* sweep();
    expect(t.eventsOf(removed, "disk_cleanup_ended")).toEqual([
      {
        stageId: null,
        host: "builder",
        trigger: "schedule",
        status: "passed",
        applied: true,
        plannedCount: 3,
        plannedBytes: 3 * GB,
        removedCount: 3,
        removedBytes: 3 * GB,
        failed: 0,
        refused: null,
        why: null,
        freeBytesBefore: 20 * GB,
        freeBytesAfter: 23 * GB,
        kept: "recent 2",
        firstLook: "",
        firstLookOwed: "",
        looked: "",
      },
    ]);
    expect(yield* told()).toEqual([]);

    later(6 * HOUR);
    yield* sweep();
    const message = "Which files are open cannot be told on this machine, so nothing was removed.";
    const refused = yield* carryOut({ ...REMOVED_THREE, removed: { count: 0, bytes: 0 }, refused: { code: "open_files_unknown", message } });
    yield* sweep();
    yield* sweep();
    expect(t.eventsOf(refused, "disk_cleanup_ended")).toMatchObject([{ refused: "open_files_unknown", why: message, removedCount: 0 }]);
    const look = `See what it planned: pnpm factorify cp runs.entries --runId ${refused}`;
    expect(yield* told()).toEqual([{ title: "The clean-up of the disk of builder removed nothing", detail: `${message} ${look}`, needsYou: true }]);

    // One that a person stopped needs nobody.
    later(6 * HOUR);
    yield* sweep();
    const stopped = underWay();
    yield* cancelRun.run(t.deps, { runId: stopped });
    yield* sweep();
    expect(t.eventsOf(stopped, "disk_cleanup_ended")).toMatchObject([{ status: "cancelled", applied: false, removedCount: 0 }]);
    expect(yield* told()).toHaveLength(1);
  }));

  // @spec INV-CLEAN-014
  it.effect("that only planned with a new rule tells a person so, once", () => Effect.gen(function* () {
    yield* builder(500);
    yield* sweep();
    const looked = yield* carryOut({ ...REMOVED_THREE, removed: { count: 0, bytes: 0 }, firstLook: ["render scratch"] });
    yield* sweep();
    expect(yield* told()).toEqual([
      {
        title: "The clean-up of the disk of builder has a new rule to look at",
        detail: `It only planned with the new rules render scratch, which remove from the next clean-up on. To keep them from that, change them in config.toml or set remove = "when_asked" under [cleanup]. See what it planned: pnpm factorify cp runs.entries --runId ${looked}`,
        needsYou: true,
      },
    ]);
  }));

  // @spec INV-CLEAN-014
  it.effect("that might not remove while space is low asks a person to remove what could go, unless nothing may be removed at all", () => Effect.gen(function* () {
    const planned = { ...REMOVED_THREE, applied: false, removed: { count: 0, bytes: 0 } };
    yield* reopen(settings({ remove: "when_asked" }));
    yield* builder(20);
    yield* sweep();
    const looked = yield* carryOut(planned);
    yield* sweep();
    expect(yield* told()).toEqual([
      {
        title: "The disk of builder is low on space",
        detail: `Its clean-ups only plan while remove = "when_asked" under [cleanup]: 3 places (3.0 GB) could go. To remove them: pnpm factorify cp cleanups.start --host builder --kind disk --apply true. See what it planned: pnpm factorify cp runs.entries --runId ${looked}`,
        needsYou: true,
      },
    ]);

    yield* reopen(settings({ remove: "never" }));
    yield* builder(20);
    yield* sweep();
    yield* carryOut(planned);
    yield* sweep();
    expect(yield* told()).toEqual([]);
  }));

  // @spec INV-CLEAN-014
  it.effect("that might not remove tells nobody of the new rules that it planned with, but of one that it could not look with", () => Effect.gen(function* () {
    yield* reopen(settings({ remove: "when_asked" }));
    yield* builder(500);
    yield* sweep();
    expect(disks()).toEqual([{ trigger: "schedule", pass: 1, apply: false, status: "queued" }]);
    const planned = { ...REMOVED_THREE, applied: false, removed: { count: 0, bytes: 0 } };
    yield* carryOut({ ...planned, firstLook: ["render scratch"] });
    yield* sweep();
    expect(yield* told()).toEqual([]);

    later(6 * HOUR);
    yield* sweep();
    const owed = yield* carryOut({ ...planned, firstLookOwed: ["render scratch"] });
    yield* sweep();
    expect(yield* told()).toEqual([
      {
        title: "The clean-up of the disk of builder could not look at a new rule",
        detail: `It could not look with the new rules render scratch yet, so the next clean-up that starts by itself only plans with them. See what it planned: pnpm factorify cp runs.entries --runId ${owed}`,
        needsYou: true,
      },
    ]);
  }));
});
