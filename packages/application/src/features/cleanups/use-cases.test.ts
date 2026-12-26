/** Asking for clean-ups, writing their settings to config.toml, and what the worker that holds one may ask. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { DiskCleanupInput } from "@factorify/cleanup";
import type { FactorifyConfig } from "@factorify/config";
import { parseJson, tempDir } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { createConfigStore } from "../../platform/config-store";
import { failureCode, fixedConfigStore, openUseCaseTestDeps } from "../../platform/testing";
import { cancelRun } from "../runs/run-control";
import { listAlerts } from "../studio/use-cases";
import { resumeRun } from "../runs/use-cases";
import { carryOut, disks, HOUR, REMOVED_THREE, settings, sweep, builder } from "../../workflows/cleanups/testing";
import { later, reopen, t, useWorkflowTest } from "../../workflows/run-workflow/testing";
import { checkRemoval, checkRuns, getCleanups, putCleanupPath, putCleanupWorktrees, removeCleanupPath, removeCleanupWorktrees, setCleanupSettings, startCleanup } from "./use-cases";

useWorkflowTest();

const RULE = { name: "render scratch", root: "/srv/renders/tmp", hosts: ["builder"], unchangedDays: 2 };
const start = (input: { readonly host?: string; readonly apply?: boolean } = {}) => startCleanup.run(t.deps, { host: "builder", kind: "disk", ...input });
const pathsOf = (runId: string) => parseJson(t.runRow(runId).manifest_json);
/** What a clean-up of the disk was started with. */
const inputOf = (runId: string): DiskCleanupInput => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ payload: DiskCleanupInput })))(t.runRow(runId).manifest_json).payload;

/** Every control-plane service over a config.toml of its own, which the test reads back. */
const withConfigFile = Effect.gen(function* () {
  const path = join(tempDir(), "config.toml");
  const { deps, auditFor } = yield* openUseCaseTestDeps(yield* createConfigStore(path));
  return { deps, auditFor, path, written: () => readFileSync(path, "utf8") };
});

describe("a clean-up that is asked for", () => {
  // @spec INV-CLEAN-018
  it.effect("removes only as far as remove lets it: always, only when a person asks, or never", () => Effect.gen(function* () {
    yield* reopen(settings({ remove: "when_asked" }));
    yield* builder(20);
    yield* sweep();
    expect(disks()).toEqual([{ trigger: "low_space", pass: 1, apply: false, status: "queued" }]);
    yield* carryOut();
    expect(yield* start({ apply: true })).toMatchObject({ host: "builder", kind: "disk", apply: true, notice: null });
    yield* carryOut();

    yield* reopen(settings({ remove: "never" }));
    yield* builder(500);
    expect(yield* failureCode(start({ apply: true }))).toBe("bad_request");
    expect(disks()).toEqual([]);
    expect(yield* start()).toMatchObject({ apply: false });
  }));

  it.effect("is answered with the one that is under way on that machine, and says why it waits for a machine without a worker", () => Effect.gen(function* () {
    yield* builder(500);
    const { runId } = yield* start();
    const refused = yield* Effect.flip(startCleanup.run(t.deps, { host: "builder", kind: "worktrees" }));
    expect(refused.code).toBe("conflict");
    expect(refused.message).toContain(runId);
    expect((yield* start({ host: "elsewhere" })).notice).toBe('No online worker is on "elsewhere" and can clean it up, so it waits until one is. Start one there with pnpm factorify worker start');
    expect((yield* getCleanups.run(t.deps, {})).machines).toMatchObject([{ host: "builder", freeGb: 500, totalGb: 1000, isLow: false, underWay: { runId, kind: "disk" }, lastDisk: null }]);
  }));

  // @spec INV-CLEAN-017
  it.effect("only plans with a rule that no clean-up of the machine passed with, unless a person asks", () => Effect.gen(function* () {
    yield* reopen(settings({}, { cleanupPaths: [{ ...RULE, unitDepth: 1, names: ["*"], unchangedDaysWhenLow: null, keepMarkers: [] }] }));
    yield* builder(500);
    yield* sweep();
    expect(pathsOf(yield* carryOut())).toMatchObject({ payload: { paths: [{ name: "render scratch", firstLook: true }] } });
    later(6 * HOUR);
    yield* sweep();
    expect(pathsOf(yield* carryOut())).toMatchObject({ payload: { paths: [{ name: "render scratch", firstLook: false }] } });

    yield* reopen(settings({}, { cleanupPaths: [{ ...RULE, unitDepth: 1, names: ["*"], unchangedDaysWhenLow: null, keepMarkers: [] }] }));
    yield* builder(500);
    const { runId } = yield* start({ apply: true });
    expect(pathsOf(runId)).toMatchObject({ payload: { paths: [{ name: "render scratch", firstLook: false }] } });
  }));

  // @spec INV-CLEAN-017
  it.effect("keeps a rule new after a clean-up that could not look with it, and says so", () => Effect.gen(function* () {
    yield* reopen(settings({}, { cleanupPaths: [{ ...RULE, unitDepth: 1, names: ["*"], unchangedDaysWhenLow: null, keepMarkers: [] }] }));
    yield* builder(500);
    yield* sweep();
    const message = "Which files are open cannot be told on this machine, so nothing was removed.";
    const refused = yield* carryOut({ ...REMOVED_THREE, removed: { count: 0, bytes: 0 }, refused: { code: "open_files_unknown", message }, firstLookOwed: ["render scratch"] });
    yield* sweep();
    const { alerts } = yield* listAlerts.run(t.deps, {});
    expect(alerts.map(({ detail }) => detail)).toEqual([
      `${message} It could not look with the new rules render scratch yet, so the next clean-up that starts by itself only plans with them. See what it planned: pnpm factorify cp runs.entries --runId ${refused}`,
    ]);
    later(6 * HOUR);
    yield* sweep();
    expect(pathsOf(yield* carryOut())).toMatchObject({ payload: { paths: [{ name: "render scratch", firstLook: true }] } });
  }));

  // @spec INV-CLEAN-018
  it.effect("is never resumed or forked, since it would remove with the rules and the permission it started with", () => Effect.gen(function* () {
    yield* builder(500);
    yield* sweep();
    const runId = yield* carryOut();
    for (const mode of ["resume", "fork"] as const) {
      const refused = yield* Effect.flip(resumeRun.run(t.deps, { runId, mode }));
      expect(refused.code).toBe("conflict");
      expect(refused.message).toContain("cleanups.start");
    }
  }));
});

describe("the worker that holds a clean-up", () => {
  // @spec INV-CLEAN-011
  it.effect("is told which folders of runs may go: of runs that are over with their whole tree, or unknown here", () => Effect.gen(function* () {
    yield* t.push("run_done");
    yield* cancelRun.run(t.deps, { runId: "run_done" });
    yield* t.push("run_going");
    yield* t.take("run_going");
    yield* builder(500);
    const { runId } = yield* start({ apply: true });
    const { attempt } = yield* t.take(runId, "builder-1");
    const ask = (over: { readonly workerId?: string; readonly runId?: string } = {}) =>
      checkRuns.run(t.deps, { workerId: "builder-1", runId, attempt, runIds: ["run_done", "run_going", "run_gone", "RUN_DONE"], ...over });

    // A folder whose name differs only in case from a run's may be that run's, on a disk that ignores case.
    expect(yield* ask()).toEqual({ settled: ["run_done", "run_gone"] });
    expect(yield* failureCode(ask({ workerId: "w1" }))).toBe("conflict");
    expect(yield* failureCode(ask({ runId: "run_going" }))).toBe("not_found");
    yield* cancelRun.run(t.deps, { runId });
    expect(yield* failureCode(ask())).toBe("conflict");
  }));

  // @spec INV-CLEAN-018
  it.effect("is told whether it may still remove, which of its rules still stand, and the time of the control plane", () => Effect.gen(function* () {
    const rule = { ...RULE, unitDepth: 1, names: ["*"], unchangedDaysWhenLow: null, keepMarkers: [] };
    yield* reopen(settings({}, { cleanupPaths: [rule] }));
    yield* builder(500);
    const { runId } = yield* start({ apply: true });
    const { attempt } = yield* t.take(runId, "builder-1");
    // What config.toml says by the time the worker asks.
    const ask = (config: FactorifyConfig, workerId = "builder-1") => checkRemoval.run({ ...t.deps, configStore: fixedConfigStore(config) }, { workerId, runId, attempt });
    const { runFolders, paths } = inputOf(runId);
    const fingerprints = [runFolders.fingerprint, ...paths.map(({ fingerprint }) => fingerprint)];

    expect(yield* ask(settings({}, { cleanupPaths: [rule] }))).toEqual({ mayRemove: true, rules: fingerprints, at: new Date().toISOString() });
    // A rule that changed is another rule, and one that went or no longer holds for the machine is none.
    const changed = yield* ask(settings({ runFoldersUnchangedDays: 30 }, { cleanupPaths: [{ ...rule, unchangedDays: 30 }] }));
    expect(changed.rules).toHaveLength(2);
    expect(changed.rules.filter((fingerprint) => fingerprints.includes(fingerprint))).toEqual([]);
    expect((yield* ask(settings({}, { cleanupPaths: [{ ...rule, hosts: ["elsewhere"] }] }))).rules).toEqual([runFolders.fingerprint]);
    expect((yield* ask(settings({ remove: "never" }, { cleanupPaths: [rule] }))).mayRemove).toBe(false);
    // A person asked for this one.
    expect((yield* ask(settings({ remove: "when_asked" }, { cleanupPaths: [rule] }))).mayRemove).toBe(true);
    expect(yield* failureCode(ask(settings(), "w1"))).toBe("conflict");
    yield* cancelRun.run(t.deps, { runId });
    expect(yield* failureCode(ask(settings()))).toBe("conflict");
  }));
});

describe("the settings of the clean-ups", () => {
  // @spec INV-CLEAN-021
  it.effect("are written to config.toml, and what it would not take as it is is refused before anything is written", () => Effect.gen(function* () {
    const { deps, auditFor, path, written } = yield* withConfigFile;
    const before = written();
    const refused = yield* Effect.flip(setCleanupSettings.run(deps, { everyHours: 500 }));
    expect(refused.code).toBe("bad_request");
    expect(refused.message).toContain("cleanup.every_hours");
    expect(written()).toBe(before);

    expect(yield* setCleanupSettings.run(deps, { everyHours: 12, remove: "when_asked" })).toMatchObject({ everyHours: 12, remove: "when_asked", minFreeGb: 50 });
    expect(written()).toContain("every_hours = 12");
    expect((yield* createConfigStore(path)).getConfig().cleanup).toMatchObject({ everyHours: 12, remove: "when_asked" });
    expect(auditFor("cleanup")).toEqual(["config.updated"]);
  }));

  // @spec INV-CLEAN-021
  it.effect("take a folder whose contents may go, with what is left out filled in, and refuse one that is no place to clean up", () => Effect.gen(function* () {
    const { deps, path, written } = yield* withConfigFile;
    const before = written();
    expect(yield* failureCode(putCleanupPath.run(deps, { ...RULE, root: "~" }))).toBe("bad_request");
    expect(yield* failureCode(putCleanupPath.run(deps, { ...RULE, hosts: [] }))).toBe("bad_request");
    expect(yield* failureCode(putCleanupPath.run(deps, { ...RULE, unchangedDays: 0 }))).toBe("bad_request");
    expect(written()).toBe(before);

    const rule = { ...RULE, unitDepth: 1, names: ["*"], unchangedDaysWhenLow: null, keepMarkers: [] };
    expect(yield* putCleanupPath.run(deps, RULE)).toEqual(rule);
    expect((yield* createConfigStore(path)).getConfig().cleanupPaths).toEqual([rule]);
    expect(yield* failureCode(removeCleanupPath.run(deps, { name: "renders" }))).toBe("not_found");
    yield* removeCleanupPath.run(deps, { name: "render scratch" });
    expect((yield* createConfigStore(path)).getConfig().cleanupPaths).toEqual([]);
  }));

  // @spec INV-CLEAN-021
  it.effect("take a repository whose merged worktrees may go, and take it out again", () => Effect.gen(function* () {
    const { deps, path } = yield* withConfigFile;
    expect(yield* failureCode(putCleanupWorktrees.run(deps, { repo: "/", hosts: ["builder"] }))).toBe("bad_request");
    expect(yield* putCleanupWorktrees.run(deps, { repo: "/srv/app", hosts: ["builder"], mergedBy: ["tip"] })).toMatchObject({ repo: "/srv/app", remote: "origin", mergedBy: ["tip"], fetch: false, minAgeHours: 24 });
    expect((yield* createConfigStore(path)).getConfig().cleanupWorktrees).toMatchObject([{ repo: "/srv/app", hosts: ["builder"], mergedBy: ["tip"] }]);
    expect(yield* failureCode(removeCleanupWorktrees.run(deps, { repo: "/srv/other" }))).toBe("not_found");
    yield* removeCleanupWorktrees.run(deps, { repo: "/srv/app" });
    expect((yield* createConfigStore(path)).getConfig().cleanupWorktrees).toEqual([]);
  }));
});
