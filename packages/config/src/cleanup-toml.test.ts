import { describe, expect, it } from "vitest";
import {
  cleanupRootProblem,
  defaultFactorifyConfig,
  IGNORED_MAY_GO,
  parseFactorifyConfigToml,
  putCleanupPathInConfigToml,
  putCleanupWorktreesInConfigToml,
  readFactorifyConfigToml,
  removeCleanupPathFromConfigToml,
  removeCleanupWorktreesFromConfigToml,
  renderDocumentedConfigToml,
  setCleanupInConfigToml,
} from "./index";

const read = (...lines: ReadonlyArray<string>) => readFactorifyConfigToml(lines.join("\n"));
const said = (...lines: ReadonlyArray<string>) => read(...lines).warnings.map(({ line, message }) => `${line}: ${message}`);

const scratch = { name: "scratch", root: "~/renders/tmp", hosts: ["builder"], unitDepth: 1, names: ["job-*"], unchangedDays: 3, unchangedDaysWhenLow: 1, keepMarkers: [".pinned"] };
const app = {
  repo: "~/src/app",
  hosts: ["*"],
  remote: "origin",
  defaultBranch: "",
  mergedBy: ["tip", "content"] as const,
  fetch: false,
  minAgeHours: 24,
  unchangedDays: 3,
  ignoredMayGo: ["node_modules", "dist"],
  inside: [],
};

describe("the clean-up settings in config.toml", () => {
  // @spec INV-CLEAN-015
  it("remove what is safe, every 6 hours, and warn below 50 GB or a tenth of the disk, when config.toml says nothing", () => {
    for (const { cleanup, cleanupPaths, cleanupWorktrees } of [defaultFactorifyConfig, parseFactorifyConfigToml("[spend]\nenforced = false\n")]) {
      expect(cleanup).toEqual({
        remove: "always",
        everyHours: 6,
        minFreeGb: 50,
        minFreePct: 10,
        targetFreeGb: 100,
        targetFreePct: 20,
        runFoldersUnchangedDays: 7,
        runFoldersUnchangedDaysWhenLow: 1,
        worktreesEveryHours: 24,
        lowSpaceEveryMinutes: 60,
        lowSpacePasses: 20,
        planMinutes: 15,
        entriesPerPlace: 1_000_000,
      });
      expect([cleanupPaths, cleanupWorktrees]).toEqual([[], []]);
    }
  });

  // @spec INV-CLEAN-015
  it("keeps each number within what works, and says so at its line", () => {
    const { config, warnings } = read(
      "[cleanup]",
      'remove = "sometimes"',
      "every_hours = 500",
      "min_free_gb = 80",
      "target_free_gb = 20",
      "run_folders_unchanged_days = 2",
      "run_folders_unchanged_days_when_low = 0.01",
      "worktrees_every_hours = 0",
      "low_space_passes = 0",
    );
    expect(config.cleanup).toMatchObject({
      remove: "always",
      everyHours: 168,
      minFreeGb: 80,
      targetFreeGb: 80,
      runFoldersUnchangedDays: 2,
      runFoldersUnchangedDaysWhenLow: 0.25,
      worktreesEveryHours: 0,
      lowSpacePasses: 1,
    });
    expect(warnings.map(({ line, setting }) => `${line} ${setting}`)).toEqual([
      "2 cleanup.remove",
      "3 cleanup.every_hours",
      "5 cleanup.target_free_gb",
      "7 cleanup.run_folders_unchanged_days_when_low",
      "9 cleanup.low_space_passes",
    ]);
    expect(read("[cleanup]", "every_hours = 0").config.cleanup.everyHours).toBe(0);
    expect(read("[cleanup]", "every_hours = 0.5").config.cleanup.everyHours).toBe(1);
  });

  // @spec INV-CLEAN-015
  it("reads a listed path with its own retention, and writes it back as it reads", () => {
    const toml = [
      "[[cleanup_paths]]",
      'name = "scratch"',
      'root = "~/renders/tmp"',
      'hosts = ["builder"]',
      "unit_depth = 1",
      'names = ["job-*"]',
      "unchanged_days = 3",
      "unchanged_days_when_low = 1",
      'keep_markers = [".pinned"]',
    ];
    const { config, warnings } = read(...toml);
    expect(warnings).toEqual([]);
    expect(config.cleanupPaths).toEqual([scratch]);
    expect(readFactorifyConfigToml(renderDocumentedConfigToml(config))).toMatchObject({ config, warnings: [] });
    expect(read("[[cleanup_paths]]", 'name = "x"', 'root = "/srv/x/tmp"', 'hosts = ["*"]').config.cleanupPaths).toEqual([
      { name: "x", root: "/srv/x/tmp", hosts: ["*"], unitDepth: 1, names: ["*"], unchangedDays: 7, unchangedDaysWhenLow: null, keepMarkers: [] },
    ]);
  });

  // @spec INV-CLEAN-015
  it("does nothing with a path whose root is the disk, a home folder or not a plain folder, and says why at its line", () => {
    for (const root of ["/", "~", "~/", "relative/tmp", "~/a/../b", "$HOME/tmp", "~/tmp/*"]) {
      const { config, warnings } = read("[[cleanup_paths]]", 'name = "bad"', `root = "${root}"`, 'hosts = ["*"]');
      expect(config.cleanupPaths).toEqual([]);
      expect(warnings).toMatchObject([{ line: 3, setting: "cleanup_paths.root" }]);
      expect(warnings[0]?.message).toContain("This block does nothing");
    }
  });

  // @spec INV-CLEAN-015
  it("asks for the machines a path is cleaned on, and counts only the last block of a name", () => {
    expect(said("[[cleanup_paths]]", 'name = "a"', 'root = "~/a/tmp"')).toEqual([
      '1: This [[cleanup_paths]] does nothing without hosts = ["..."]: name the machines it is cleaned on, or ["*"] for every one.',
    ]);
    const twice = read(
      "[[cleanup_paths]]",
      'name = "a"',
      'root = "~/a/tmp"',
      'hosts = ["*"]',
      "[[cleanup_paths]]",
      'name = "a"',
      'root = "~/b/tmp"',
      'hosts = ["*"]',
    );
    expect(twice.config.cleanupPaths.map(({ root }) => root)).toEqual(["~/b/tmp"]);
    expect(twice.warnings.map(({ line }) => line)).toEqual([6]);
  });

  // @spec INV-CLEAN-015
  it("drops patterns that cannot match a name, and warns of a root inside another root on the same machine", () => {
    const { config, warnings } = read(
      "[[cleanup_paths]]",
      'name = "outer"',
      'root = "~/work"',
      'hosts = ["builder"]',
      'names = ["a/b", "", "job-?"]',
      "unit_depth = 7",
      "[[cleanup_paths]]",
      'name = "inner"',
      'root = "~/work/cache"',
      'hosts = ["*"]',
    );
    expect(config.cleanupPaths.map(({ names, unitDepth }) => ({ names, unitDepth }))).toEqual([
      { names: ["job-?"], unitDepth: 3 },
      { names: ["*"], unitDepth: 1 },
    ]);
    expect(warnings.map(({ line, setting }) => `${line} ${setting}`)).toEqual(["5 cleanup_paths.names", "6 cleanup_paths.unit_depth", "9 cleanup_paths.root"]);
    expect(warnings[2]?.message).toContain('"outer"');
  });

  // @spec INV-CLEAN-015
  it("reads the repositories whose merged worktrees may go, with what proves a branch merged", () => {
    const { config, warnings } = read(
      "[[cleanup_worktrees]]",
      'repo = "~/src/app"',
      'hosts = ["*"]',
      'ignored_may_go = ["node_modules", "dist"]',
      "[[cleanup_worktrees]]",
      'repo = "/srv/b"',
      'hosts = ["builder"]',
      'merged_by = ["squash"]',
      'remote = "up stream"',
    );
    expect(config.cleanupWorktrees).toEqual([app, { ...app, repo: "/srv/b", hosts: ["builder"], ignoredMayGo: IGNORED_MAY_GO }]);
    expect(warnings.map(({ line, setting }) => `${line} ${setting}`)).toEqual(["8 cleanup_worktrees.merged_by", "9 cleanup_worktrees.remote"]);
    expect(IGNORED_MAY_GO).toContain("node_modules");
    expect(readFactorifyConfigToml(renderDocumentedConfigToml(config))).toMatchObject({ config, warnings: [] });
  });
});

describe("a root that may be cleaned up", () => {
  it("is a folder written out in full, not the disk or a home folder, and holds no pattern or variable", () => {
    for (const fine of ["~/renders/tmp", "/srv/builds/cache", "~/Library/Caches/tool"]) expect(cleanupRootProblem(fine)).toBeUndefined();
    for (const [bad, part] of [
      ["", "empty"],
      ["/", "whole disk"],
      ["//", "whole disk"],
      ["~", "home folder"],
      ["~/", "home folder"],
      ["~user/tmp", "absolute"],
      ["tmp", "absolute"],
      ["/a/./b", ". or .."],
      ["/a/b/..", ". or .."],
      ["${HOME}/x", "variable"],
      ["/a/[ab]", "pattern"],
      ["/a\nb", "line"],
      [`/${"a".repeat(600)}`, "long"],
    ] as const) {
      expect(cleanupRootProblem(bad)).toContain(part);
    }
  });
});

describe("writing the clean-up settings", () => {
  const commented = renderDocumentedConfigToml(defaultFactorifyConfig);

  // @spec INV-CLEAN-022
  it("changes only the lines of the settings it is given, and they count at once", () => {
    const { toml, config, warnings } = setCleanupInConfigToml(commented, { minFreeGb: 40, remove: "when_asked" });
    const before = commented.split("\n");
    const after = toml.split("\n");
    expect(after).toHaveLength(before.length);
    expect(new Set(after.filter((line, at) => line !== before[at]))).toEqual(new Set(["min_free_gb = 40", 'remove = "when_asked"']));
    expect(config.cleanup).toMatchObject({ minFreeGb: 40, remove: "when_asked" });
    expect(warnings).toEqual([]);
    const added = setCleanupInConfigToml("[spend]\nenforced = false\n", { everyHours: 12 });
    expect(added.config.cleanup).toEqual({ ...defaultFactorifyConfig.cleanup, everyHours: 12 });
    expect(added.warnings).toEqual([]);
  });

  // @spec INV-CLEAN-022
  it("adds, changes and takes out a path or a repository by its name, and leaves the rest as it was", () => {
    const added = putCleanupPathInConfigToml(commented, scratch);
    expect(added.config.cleanupPaths).toEqual([scratch]);
    expect(added.warnings).toEqual([]);
    const changed = putCleanupPathInConfigToml(added.toml, { ...scratch, unchangedDays: 5, unchangedDaysWhenLow: null });
    expect(changed.config.cleanupPaths).toEqual([{ ...scratch, unchangedDays: 5, unchangedDaysWhenLow: null }]);
    expect(changed.toml.split("\n").length).toBeLessThanOrEqual(added.toml.split("\n").length);
    const removed = removeCleanupPathFromConfigToml(changed.toml, "scratch");
    expect(removed.config.cleanupPaths).toEqual([]);
    expect(removed.toml).toBe(commented);

    const withRepo = putCleanupWorktreesInConfigToml(commented, app);
    expect(withRepo.config.cleanupWorktrees).toEqual([app]);
    expect(withRepo.warnings).toEqual([]);
    expect(putCleanupWorktreesInConfigToml(withRepo.toml, { ...app, fetch: true }).config.cleanupWorktrees).toEqual([{ ...app, fetch: true }]);
    expect(removeCleanupWorktreesFromConfigToml(withRepo.toml, app.repo).toml).toBe(commented);
  });
});
