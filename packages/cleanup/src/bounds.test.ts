/** What keeps a clean-up's record short, and what it chooses to remove when space is low. */
import { describe, expect, it } from "@effect/vitest";
import { batchesOf, choosePlaces, diskPlanOf, endOfDisk, endOfWorktrees, worktreePlanOf } from "./bounds";
import {
  bytesToFree,
  CLEANUP_LIMITS,
  type DiskCleanupInput,
  type DiskPlan,
  isLow,
  KeptReason,
  type PathRule,
  type Place,
  type Refusal,
  type RuleLook,
  shortPath,
  type Tally,
  tallyKept,
  type Worktree,
  type WorktreeCleanupInput,
  type WorktreePlan,
} from "./plan";

const GB = 1024 ** 3;
const space = { minFreeGb: 50, minFreePct: 10, targetFreeGb: 100, targetFreePct: 20 };
const place = (name: string, over: Partial<Place> = {}): Place => ({ rule: "scratch", path: `/srv/tmp/${name}`, bytes: GB, newestMs: 0, dev: "1", ino: name, onlyBecauseLow: false, ...over });

describe("when space is low", () => {
  // @spec INV-CLEAN-012
  it("is below the smaller of the two thresholds, and never when the disk could not be measured or the threshold is 0", () => {
    const disk = (freeGb: number, totalGb: number) => ({ freeBytes: freeGb * GB, totalBytes: totalGb * GB });
    expect(isLow(disk(40, 1000), space)).toBe(true);
    expect(isLow(disk(60, 1000), space)).toBe(false);
    // A tenth of a small disk is less than 50 GB, so that counts.
    expect(isLow(disk(30, 256), space)).toBe(false);
    expect(isLow(disk(20, 256), space)).toBe(true);
    expect(isLow(null, space)).toBe(false);
    expect(isLow(disk(1, 1000), { ...space, minFreeGb: 0 })).toBe(false);
    expect(bytesToFree(disk(40, 1000), space)).toBe(60 * GB);
    expect(bytesToFree(disk(20, 256), space)).toBe(Math.min(100, 0.2 * 256) * GB - 20 * GB);
    expect(bytesToFree(disk(400, 1000), space)).toBe(0);
    expect(bytesToFree(null, space)).toBe(0);
  });

  // @spec INV-CLEAN-012
  it("removes what may go only then, the longest unchanged first, until the target is free", () => {
    const places = [
      place("young", { newestMs: 30, onlyBecauseLow: true }),
      place("old", { newestMs: 10, onlyBecauseLow: true }),
      place("always", { newestMs: 20 }),
      place("older", { newestMs: 5, onlyBecauseLow: true }),
    ];
    expect(choosePlaces(places, 0).chosen.map(({ ino }) => ino)).toEqual(["always"]);
    // What goes anyway counts towards the target first.
    const { chosen, notNeeded } = choosePlaces(places, 1.5 * GB);
    expect(chosen.map(({ ino }) => ino)).toEqual(["older", "always"]);
    expect(notNeeded.map(({ ino }) => ino)).toEqual(["old", "young"]);
    expect(choosePlaces(places, 10 * GB).chosen.map(({ ino }) => ino)).toEqual(["older", "old", "always", "young"]);
  });
});

describe("the record of a clean-up", () => {
  // @spec INV-CLEAN-010
  it("counts what stays by its reason, with what it holds and at most three short examples", () => {
    const kept = Array.from({ length: 5000 }, (_, at) => ({ reason: at % 2 === 0 ? ("open" as const) : ("recent" as const), bytes: 10, path: `/srv/tmp/${"deep/".repeat(200)}${at}` }));
    const tallies = tallyKept(kept);
    expect(tallies.map(({ reason, count, bytes }) => ({ reason, count, bytes }))).toEqual([
      { reason: "open", count: 2500, bytes: 25_000 },
      { reason: "recent", count: 2500, bytes: 25_000 },
    ]);
    for (const { examples } of tallies) {
      expect(examples).toHaveLength(CLEANUP_LIMITS.examplesPerReason);
      for (const example of examples) expect(example.length).toBeLessThanOrEqual(CLEANUP_LIMITS.exampleChars);
    }
    expect(JSON.stringify(tallies).length).toBeLessThan(3000);
    expect(shortPath("/a/b", 300)).toBe("/a/b");
    expect(shortPath(`/a/${"b".repeat(400)}/end`, 40)).toMatch(/^\.\.\..*\/end$/);
  });

  // @spec INV-CLEAN-010
  it("keeps a whole plan within its characters, however long what its rules, reasons and places say, and counts the rest", () => {
    const long = (at: number) => `/srv/${"deep/".repeat(400)}${at}`;
    const rules: ReadonlyArray<RuleLook> = Array.from({ length: 52 }, (_, at) => ({
      rule: `rule ${at}`,
      root: long(at),
      firstLook: false,
      refused: { code: "protected", message: `${long(at)} is in or holds ${long(at + 1)}` },
      seen: { count: 1, bytes: 1 },
      removable: { count: 0, bytes: 0 },
    }));
    const kept: ReadonlyArray<Tally> = KeptReason.literals.map((reason) => ({ reason, count: 1, bytes: 1, examples: [1, 2, 3].map((at) => shortPath(long(at))) }));
    const places = Array.from({ length: 2000 }, (_, at) => place(`${"x".repeat(900)}-${at}`));
    const refused = { code: "open_files_unknown", message: long(0).repeat(10) };
    const plan = diskPlanOf({ machineId: "m", at: "now", disk: null, low: false, rules, kept, places: [place(long(0)), ...places], removable: { count: 2001, bytes: 2001 * GB }, refused });
    expect(JSON.stringify(plan).length).toBeLessThanOrEqual(CLEANUP_LIMITS.planChars);
    expect(plan.places.length).toBeGreaterThan(0);
    expect(plan.places.length).toBeLessThanOrEqual(CLEANUP_LIMITS.placesPerPlan);
    expect(plan.places).toEqual(places.slice(0, plan.places.length));
    const counted = (reason: string, { kept: tallies }: { readonly kept: ReadonlyArray<Tally> }) => tallies.find((tally) => tally.reason === reason)?.count;
    // Each reason was there once already. A path too long to be written down whole is kept, and not cut: what is
    // removed is named exactly.
    expect(counted("odd_name", plan)).toBe(1 + 1);
    expect(counted("over_limit", plan)).toBe(1 + 2000 - plan.places.length);
    expect(plan.refused?.message.length).toBeLessThanOrEqual(CLEANUP_LIMITS.messageChars);
    expect(diskPlanOf({ ...plan, rules: [], kept: [], places: [place("a")] }).places).toEqual([place("a")]);

    const worktrees: ReadonlyArray<Worktree> = Array.from({ length: 600 }, (_, at) => ({ repo: "/srv/app", path: `/srv/app-worktrees/${"w".repeat(900)}-${at}`, branch: `feature/${at}`, head: "a".repeat(40), mergedBy: "tip" }));
    const odd: Worktree = { repo: "/srv/app", path: "/srv/app-worktrees/odd", branch: "b".repeat(2000), head: "a".repeat(40), mergedBy: "content" };
    const worktreePlan = worktreePlanOf({ machineId: "m", at: "now", rules, kept, worktrees: [odd, ...worktrees], removable: { count: 601, bytes: 0 } });
    expect(JSON.stringify(worktreePlan).length).toBeLessThanOrEqual(CLEANUP_LIMITS.planChars);
    expect(worktreePlan.worktrees).toEqual(worktrees.slice(0, worktreePlan.worktrees.length));
    expect(counted("odd_name", worktreePlan)).toBe(1 + 1);
    expect(counted("over_limit", worktreePlan)).toBe(1 + 600 - worktreePlan.worktrees.length);
  });

  // @spec INV-CLEAN-017
  it("says which rules it looked with, and which new ones it could not look with yet, as its plan or the rule was refused", () => {
    const none = { count: 0, bytes: 0 };
    const rule = (name: string, firstLook: boolean): PathRule => ({ name, root: `/srv/${name}`, unitDepth: 1, names: ["*"], unchangedDays: 7, unchangedDaysWhenLow: null, keepMarkers: [], fingerprint: `f-${name}`, firstLook });
    const looked = (name: string, refused?: Refusal): RuleLook => ({ rule: name, root: `/srv/${name}`, firstLook: false, ...(refused ? { refused } : {}), seen: none, removable: none });
    const missing = { code: "missing", message: "It is not there" };
    const input: DiskCleanupInput = {
      host: "builder",
      trigger: "schedule",
      apply: true,
      pass: 1,
      space,
      runFolders: { unchangedDays: 7, unchangedDaysWhenLow: 1, fingerprint: "f-runs" },
      paths: [rule("renders", true), rule("caches", true), rule("logs", false)],
      planMinutes: 15,
      entriesPerPlace: 1000,
    };
    const plan: DiskPlan = { machineId: "m-1", at: "2026-12-26T10:00:00.000Z", disk: null, low: false, rules: [looked("run-folders"), looked("renders"), looked("caches", missing), looked("logs")], kept: [], places: [], removable: none };
    expect(endOfDisk(input, plan, [])).toMatchObject({ looked: ["f-renders", "f-logs"], firstLook: ["renders"], firstLookOwed: ["caches"] });
    expect(endOfDisk(input, { ...plan, refused: { code: "open_files_unknown", message: "lsof is not installed" } }, [])).toMatchObject({ looked: [], firstLook: [], firstLookOwed: ["renders", "caches"] });

    const repos: WorktreeCleanupInput["repos"] = ["/srv/app", "/srv/gone"].map((repo) => ({ repo, remote: "origin", defaultBranch: "", mergedBy: ["tip"], fetch: false, minAgeHours: 24, unchangedDays: 3, ignoredMayGo: [], inside: [], fingerprint: `f-${repo}`, firstLook: true }));
    const worktreePlan: WorktreePlan = { machineId: "m-1", at: plan.at, rules: [looked("/srv/app"), looked("/srv/gone", missing)], kept: [], worktrees: [], removable: none };
    expect(endOfWorktrees({ host: "builder", trigger: "schedule", apply: true, repos, planMinutes: 15 }, worktreePlan, [])).toMatchObject({ looked: ["f-/srv/app"], firstLook: ["/srv/app"], firstLookOwed: ["/srv/gone"] });
  });

  // @spec INV-CLEAN-020
  it("removes in batches of at most a hundred, in the order of the plan", () => {
    const places = Array.from({ length: 250 }, (_, at) => place(String(at)));
    const batches = batchesOf(places);
    expect(batches.map((batch) => batch.length)).toEqual([100, 100, 50]);
    expect(batches.flat()).toEqual(places);
    expect(batchesOf([])).toEqual([]);
  });
});
