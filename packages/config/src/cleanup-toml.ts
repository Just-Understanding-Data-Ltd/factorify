/**
 * The settings of clean-up in config.toml: [cleanup], each [[cleanup_paths]] with its own retention, and each
 * [[cleanup_worktrees]] with its own rules. What only a machine can tell, such as where a root really leads, its
 * worker checks again before it looks inside.
 */
import { Schema } from "effect";
import { type CleanupPathConfig, type CleanupSettings, type CleanupWorktreesConfig, type FactorifyConfig, MergedBySchema } from "./factorify-config.ts";
import { between, type TomlReader, type TomlTableReader, wholeBetween } from "./toml-reader.ts";

export const CLEANUP_TABLE = "cleanup";
export const CLEANUP_PATHS = "cleanup_paths";
export const CLEANUP_WORKTREES = "cleanup_worktrees";

/** More would make a plan too long to keep. */
export const MOST_CLEANUP_PATHS = 50;
export const MOST_CLEANUP_WORKTREES = 20;
const MOST_NAMES = 20;
const MOST_KEEP_MARKERS = 10;
const MOST_IGNORED = 50;
const MOST_ROOT_CHARS = 500;
/** Never less: a place that only just went quiet may be about to be used again. */
const UNCHANGED_FLOOR_DAYS = 0.25;

interface Range {
  readonly min: number;
  readonly max: number;
  readonly off?: number;
  readonly whole?: boolean;
}

const fit = ({ min, max, off, whole }: Range) => (value: number): number =>
  off !== undefined && value <= off ? off : whole ? wholeBetween(min, max)(Math.ceil(value)) : between(min, max)(value);

const quote = (value: string): string => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const list = (items: ReadonlyArray<string>): string => `[${items.map(quote).join(", ")}]`;

/** What every machine is cleaned up on when [[cleanup_paths]] says `hosts = ["*"]`. */
export const EVERY_HOST = "*";

/** What is made again by a command, and may go with a worktree that git has nothing else to keep for. */
export const IGNORED_MAY_GO: ReadonlyArray<string> = [
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  "target",
  ".venv",
  "__pycache__",
  ".DS_Store",
];

/** The numbers of [cleanup], by the names they have there. */
const CLEANUP_NUMBER_KEYS = {
  everyHours: "every_hours",
  minFreeGb: "min_free_gb",
  minFreePct: "min_free_pct",
  targetFreeGb: "target_free_gb",
  targetFreePct: "target_free_pct",
  runFoldersUnchangedDays: "run_folders_unchanged_days",
  runFoldersUnchangedDaysWhenLow: "run_folders_unchanged_days_when_low",
  worktreesEveryHours: "worktrees_every_hours",
  lowSpaceEveryMinutes: "low_space_every_minutes",
  lowSpacePasses: "low_space_passes",
  planMinutes: "plan_minutes",
  entriesPerPlace: "entries_per_place",
} as const;

type CleanupNumber = keyof typeof CLEANUP_NUMBER_KEYS;

const CLEANUP_NUMBERS: ReadonlyArray<CleanupNumber> = [
  "everyHours",
  "minFreeGb",
  "minFreePct",
  "targetFreeGb",
  "targetFreePct",
  "runFoldersUnchangedDays",
  "runFoldersUnchangedDaysWhenLow",
  "worktreesEveryHours",
  "lowSpaceEveryMinutes",
  "lowSpacePasses",
  "planMinutes",
  "entriesPerPlace",
];

/** The ranges of [cleanup]. `off` is allowed besides. */
const CLEANUP_RANGES: { readonly [Key in CleanupNumber]: Range } = {
  everyHours: { min: 1, max: 168, off: 0, whole: true },
  minFreeGb: { min: 0, max: 100_000 },
  minFreePct: { min: 1, max: 90 },
  targetFreeGb: { min: 0, max: 100_000 },
  targetFreePct: { min: 1, max: 95 },
  runFoldersUnchangedDays: { min: 1, max: 365 },
  runFoldersUnchangedDaysWhenLow: { min: UNCHANGED_FLOOR_DAYS, max: 365 },
  worktreesEveryHours: { min: 1, max: 720, off: 0, whole: true },
  lowSpaceEveryMinutes: { min: 10, max: 1440, whole: true },
  lowSpacePasses: { min: 1, max: 100, whole: true },
  planMinutes: { min: 1, max: 120, whole: true },
  entriesPerPlace: { min: 1000, max: 10_000_000, whole: true },
};

/** The ranges of a listed path. */
const PATH_RANGES = {
  unitDepth: { min: 1, max: 3, whole: true },
  unchangedDays: { min: UNCHANGED_FLOOR_DAYS, max: 3650 },
} as const;

/** The ranges of a listed repository. */
const WORKTREE_RANGES = {
  minAgeHours: { min: 1, max: 8760 },
  unchangedDays: { min: UNCHANGED_FLOOR_DAYS, max: 365 },
} as const;

/** The [cleanup] lines that set what is given, each kept within its range, as `[key, value]`. */
export const cleanupSettingLines = (change: Partial<CleanupSettings>): ReadonlyArray<readonly [string, string]> => [
  ...(change.remove === undefined ? [] : [["remove", quote(change.remove)] as const]),
  ...CLEANUP_NUMBERS.flatMap((field) => {
    const value = change[field];
    return value === undefined ? [] : [[CLEANUP_NUMBER_KEYS[field], String(fit(CLEANUP_RANGES[field])(value))] as const];
  }),
];

/**
 * Why this text may not be the root of a clean-up, or undefined when it may. It reads the text alone: the worker checks
 * where it really leads, and refuses system folders, home folders and those of Factorify itself.
 */
export const cleanupRootProblem = (root: string): string | undefined => {
  if (root.trim() === "") return "is empty";
  if (root.length > MOST_ROOT_CHARS) return `is too long: at most ${MOST_ROOT_CHARS} characters`;
  if (/[\n\r\0]/.test(root)) return "holds a line break";
  if (root.includes("$")) return "may not name a variable: write the folder itself";
  if (/^\/+$/.test(root)) return "is the whole disk: name a folder on it";
  if (/^~\/*$/.test(root)) return "is the home folder: name a folder in it";
  if (!root.startsWith("/") && !root.startsWith("~/")) return "must be absolute, or begin with ~/";
  if (root.split("/").some((part) => part === "." || part === "..")) return "may not hold . or .. : write the folder itself";
  if (/[*?[\]]/.test(root)) return "may not hold a pattern: put patterns in names";
  return undefined;
};

/** A pattern for a file name: `*` and `?` stand for any characters and any one. Why one cannot be used, or undefined. */
const globProblem = (glob: string): string | undefined => {
  if (glob === "") return "is empty";
  if (glob.includes("/")) return "holds a /, but it is matched against one name";
  if (glob.length > 100) return "is longer than 100 characters";
  return undefined;
};

/** A file name, as a keep marker or an ignored name is written. */
const nameProblem = (name: string): string | undefined => (name === "" || name.includes("/") || name === "." || name === ".." ? "is no file name" : undefined);

const isMergedBy = Schema.is(MergedBySchema);
const BOTH_WAYS: CleanupWorktreesConfig["mergedBy"] = ["tip", "content"];

const PATH_NAME = /^[A-Za-z0-9 _.-]{1,60}$/;
const REMOTE_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH_NAME = /^(?:[A-Za-z0-9._/-]{1,200})?$/;

export const renderCleanupTable = (cleanup: CleanupSettings): string =>
  [
    `[${CLEANUP_TABLE}]`,
    "# Each machine with a worker removes what is safe to remove: the folders of finished runs, the paths in",
    "# [[cleanup_paths]] and the merged git worktrees in [[cleanup_worktrees]]. It writes down what it will remove, and",
    "# why, before it removes anything, and checks each place again just before. Nothing that is open, holds a file named",
    "# KEEP, holds a repository or a worktree of its own, is tracked by git or sits on another disk is removed.",
    "# \"always\" lets clean-ups that start by themselves remove. \"when_asked\" removes only when you ask, with",
    "# factorify cp cleanups.start --host <host> --kind disk --apply true: the clean-ups that start by themselves only",
    "# say what they would remove, and ask you when space is low. \"never\" removes nothing, though every clean-up still",
    "# says what it would remove. A change counts from the next batch of a clean-up under way.",
    `remove = ${quote(cleanup.remove)}`,
    "# How often each machine is cleaned up, from 1 hour to 168 (a week). 0: only when asked, or with remove = \"always\"",
    "# when space is low.",
    `every_hours = ${cleanup.everyHours}`,
    "# Space is low on a disk with less free than the smaller of these two. Then factorify diagnose warns, and with",
    "# remove = \"always\" a clean-up starts at once, in which places with unchanged_days_when_low go sooner.",
    "# min_free_gb = 0 never looks at free space. The control plane's own finished files go to R2 by [storage]",
    "# local_files_min_free_gb instead, which is apart from this.",
    `min_free_gb = ${cleanup.minFreeGb}`,
    `min_free_pct = ${cleanup.minFreePct}`,
    "# A clean-up because of low space goes on until the smaller of these is free, or nothing more may go.",
    `target_free_gb = ${cleanup.targetFreeGb}`,
    `target_free_pct = ${cleanup.targetFreePct}`,
    "# The folder in which a run worked goes once the run and the runs it started are over and nothing in it changed for",
    "# this many days, from 1 to 365, or for this many while space is low, from 0.25 (6 hours). What the runs of another",
    "# control plane left on the machine goes by the first alone, since whether they are over cannot be asked.",
    `run_folders_unchanged_days = ${cleanup.runFoldersUnchangedDays}`,
    `run_folders_unchanged_days_when_low = ${cleanup.runFoldersUnchangedDaysWhenLow}`,
    "# How often merged git worktrees are cleaned up, from 1 hour to 720 (30 days). 0: only when asked.",
    `worktrees_every_hours = ${cleanup.worktreesEveryHours}`,
    "# While space stays low, a clean-up starts at most this often, from 10 to 1440 minutes, and at most this many follow",
    "# each other, from 1 to 100, before the next waits for every_hours.",
    `low_space_every_minutes = ${cleanup.lowSpaceEveryMinutes}`,
    `low_space_passes = ${cleanup.lowSpacePasses}`,
    "# How long a clean-up may look before it plans with what it saw, from 1 to 120 minutes, and how many files and",
    "# folders one place may hold before it is kept without being checked to the end, from 1000 to 10000000.",
    `plan_minutes = ${cleanup.planMinutes}`,
    `entries_per_place = ${cleanup.entriesPerPlace}`,
  ].join("\n");

export const renderCleanupPathBlock = (rule: CleanupPathConfig): string =>
  [
    `[[${CLEANUP_PATHS}]]`,
    `name = ${quote(rule.name)}`,
    `root = ${quote(rule.root)}`,
    `hosts = ${list(rule.hosts)}`,
    `unit_depth = ${rule.unitDepth}`,
    `names = ${list(rule.names)}`,
    `unchanged_days = ${rule.unchangedDays}`,
    ...(rule.unchangedDaysWhenLow === null ? [] : [`unchanged_days_when_low = ${rule.unchangedDaysWhenLow}`]),
    ...(rule.keepMarkers.length > 0 ? [`keep_markers = ${list(rule.keepMarkers)}`] : []),
  ].join("\n");

export const renderCleanupWorktreesBlock = (rule: CleanupWorktreesConfig): string =>
  [
    `[[${CLEANUP_WORKTREES}]]`,
    `repo = ${quote(rule.repo)}`,
    `hosts = ${list(rule.hosts)}`,
    `remote = ${quote(rule.remote)}`,
    `default_branch = ${quote(rule.defaultBranch)}`,
    `merged_by = ${list(rule.mergedBy)}`,
    `fetch = ${rule.fetch}`,
    `min_age_hours = ${rule.minAgeHours}`,
    `unchanged_days = ${rule.unchangedDays}`,
    `ignored_may_go = ${list(rule.ignoredMayGo)}`,
    ...(rule.inside.length > 0 ? [`inside = ${list(rule.inside)}`] : []),
  ].join("\n");

const commentedOut = (text: string): string => text.replace(/^/gm, "# ");

const EXAMPLE_PATH = commentedOut(
  renderCleanupPathBlock({ name: "render scratch", root: "~/renders/tmp", hosts: ["builder"], unitDepth: 1, names: ["job-*"], unchangedDays: 3, unchangedDaysWhenLow: 1, keepMarkers: [".pinned"] }),
);

const EXAMPLE_WORKTREES = commentedOut(
  renderCleanupWorktreesBlock({
    repo: "~/src/app",
    hosts: ["builder"],
    remote: "origin",
    defaultBranch: "",
    mergedBy: ["tip", "content"],
    fetch: false,
    minAgeHours: 24,
    unchangedDays: 3,
    ignoredMayGo: IGNORED_MAY_GO,
    inside: ["~/src/app-worktrees"],
  }),
);

/** [cleanup], the listed paths and the listed repositories, each with what it means, or a commented example of one. */
export const renderCleanupTables = ({ cleanup, cleanupPaths, cleanupWorktrees }: Pick<FactorifyConfig, "cleanup" | "cleanupPaths" | "cleanupWorktrees">): string =>
  [
    renderCleanupTable(cleanup),
    "",
    "# A folder whose contents may go. Each entry unit_depth levels below root (1: what root holds) whose name matches",
    "# names is one place, which goes whole once nothing in it changed for unchanged_days, and sooner by",
    "# unchanged_days_when_low while space is low. A place is kept while it is open, holds a file named KEEP or one of",
    "# keep_markers (or root or a folder on the way to it does), holds a repository or a worktree of its own, holds what",
    "# git tracks or is not ignored by git, or is on another disk. Links are removed, never followed. hosts names the",
    "# machines it is cleaned on, by their host names, or [\"*\"] for every one. Clean-ups that start by themselves only",
    "# plan with a new path until one has looked with it, so that you can see what it would remove.",
    cleanupPaths.length > 0 ? cleanupPaths.map(renderCleanupPathBlock).join("\n\n") : EXAMPLE_PATH,
    "",
    "# A git repository whose linked worktrees go once git status is clean, every ignored file in it is one that",
    "# ignored_may_go names, all of its branch is on remote, and that branch is merged into default_branch (\"\" asks the",
    "# remote). merged_by says what shows that: \"tip\", its last commit is there, or \"content\", all of its changes are,",
    "# as after a squash merge. git itself removes it, without --force, and the branches stay. fetch = true fetches",
    "# from remote first.",
    cleanupWorktrees.length > 0 ? cleanupWorktrees.map(renderCleanupWorktreesBlock).join("\n\n") : EXAMPLE_WORKTREES,
  ].join("\n");

const readRange = (table: TomlTableReader, key: string, fallback: number, range: Range): number => table.number(key, fallback, fit(range));

/** Text within a folder of a home: `~/...` or absolute. Warns and answers undefined when it may not be a root. */
const rootOf = (block: TomlTableReader, key: string): string | undefined => {
  const root = block.needed(key);
  if (root === undefined) return undefined;
  const problem = cleanupRootProblem(root);
  if (problem === undefined) return root;
  block.refuse(key, `= ${quote(root)} ${problem}. This block does nothing.`);
  return undefined;
};

/** The entries of a list that are usable, warning of the others; `fallback` when none is left. */
const usable = (block: TomlTableReader, key: string, fallback: ReadonlyArray<string>, most: number, problemOf: (item: string) => string | undefined): ReadonlyArray<string> => {
  const written = block.texts(key, fallback);
  const bad = written.flatMap((item) => {
    const problem = problemOf(item);
    return problem === undefined ? [] : [`${quote(item)} ${problem}`];
  });
  const fine = written.filter((item) => problemOf(item) === undefined);
  const kept = fine.slice(0, most);
  if (bad.length > 0) block.warn(key, `leaves out ${bad.join("; ")}.${kept.length === 0 ? ` ${list(fallback)} is used.` : ""}`);
  if (fine.length > most) block.warn(key, `holds more than ${most}: only the first ${most} count.`);
  return kept.length > 0 ? kept : fallback;
};

const insideOf = (inner: string, outer: string): boolean => `${inner.replace(/\/+$/, "")}/`.startsWith(`${outer.replace(/\/+$/, "")}/`);
const sharesHost = (one: ReadonlyArray<string>, other: ReadonlyArray<string>): boolean =>
  one.includes(EVERY_HOST) || other.includes(EVERY_HOST) || one.some((host) => other.includes(host));

interface ReadBlock<A> {
  readonly key: string;
  readonly value: A;
}

/** Each block of a list by its key, the last of a key counting; those beyond `most` are left out with a warning. */
const lastOfEach = <A>(
  blocks: ReadonlyArray<TomlTableReader>,
  { most, header, keyName }: { readonly most: number; readonly header: string; readonly keyName: string },
  readBlock: (block: TomlTableReader) => ReadBlock<A> | undefined,
): ReadonlyArray<{ readonly value: A; readonly block: TomlTableReader }> => {
  const read = new Map<string, { readonly value: A; readonly block: TomlTableReader }>();
  blocks.forEach((block, at) => {
    if (at >= most) {
      block.ignore(`only the first ${most} ${header} blocks count`);
      return;
    }
    const found = readBlock(block);
    if (found === undefined) return;
    if (read.delete(found.key)) block.warn(keyName, `= ${quote(found.key)} is there already, further up. Only this block counts.`);
    read.set(found.key, { value: found.value, block });
  });
  return [...read.values()];
};

const readPath = (block: TomlTableReader): ReadBlock<CleanupPathConfig> | undefined => {
  const name = block.needed("name");
  if (name === undefined) return undefined;
  if (!PATH_NAME.test(name)) {
    block.ignore(`name = ${quote(name)} may have only letters, digits, spaces, -, _ and ., at most 60`);
    return undefined;
  }
  const root = rootOf(block, "root");
  if (root === undefined) return undefined;
  const hosts = block.neededList("hosts", `name the machines it is cleaned on, or ["${EVERY_HOST}"] for every one`);
  if (hosts === undefined) return undefined;
  const unchangedDays = readRange(block, "unchanged_days", 7, PATH_RANGES.unchangedDays);
  const whenLow = block.own("unchanged_days_when_low", "unchanged_days", between(UNCHANGED_FLOOR_DAYS, unchangedDays));
  return {
    key: name,
    value: {
      name,
      root,
      hosts,
      unitDepth: readRange(block, "unit_depth", 1, PATH_RANGES.unitDepth),
      names: usable(block, "names", ["*"], MOST_NAMES, globProblem),
      unchangedDays,
      unchangedDaysWhenLow: whenLow,
      keepMarkers: usable(block, "keep_markers", [], MOST_KEEP_MARKERS, nameProblem),
    },
  };
};

const readWorktrees = (block: TomlTableReader): ReadBlock<CleanupWorktreesConfig> | undefined => {
  const repo = rootOf(block, "repo");
  if (repo === undefined) return undefined;
  const hosts = block.neededList("hosts", `name the machines it is cleaned on, or ["${EVERY_HOST}"] for every one`);
  if (hosts === undefined) return undefined;
  const written = block.texts("merged_by", ["tip", "content"]);
  const mergedBy = written.filter(isMergedBy);
  if (mergedBy.length !== written.length || mergedBy.length === 0) {
    block.warn("merged_by", `may hold only "tip" and "content"${mergedBy.length === 0 ? ', so ["tip", "content"] is used' : ""}.`);
  }
  return {
    key: repo,
    value: {
      repo,
      hosts,
      remote: block.text("remote", "origin", (remote) => (REMOTE_NAME.test(remote) ? remote : "origin")),
      defaultBranch: block.text("default_branch", "", (branch) => (BRANCH_NAME.test(branch) ? branch : "")),
      mergedBy: mergedBy.length > 0 ? [...new Set(mergedBy)] : BOTH_WAYS,
      fetch: block.flag("fetch", false),
      minAgeHours: readRange(block, "min_age_hours", 24, WORKTREE_RANGES.minAgeHours),
      unchangedDays: readRange(block, "unchanged_days", 3, WORKTREE_RANGES.unchangedDays),
      ignoredMayGo: usable(block, "ignored_may_go", IGNORED_MAY_GO, MOST_IGNORED, globProblem),
      inside: usable(block, "inside", [], MOST_IGNORED, (folder) => cleanupRootProblem(folder)),
    },
  };
};

const trimmed = (root: string): string => root.replace(/\/+$/, "");

/** Warns of a root inside another one on a machine that both are cleaned on: only the one deeper in counts there. */
const warnOfNested = (paths: ReadonlyArray<{ readonly value: CleanupPathConfig; readonly block: TomlTableReader }>): void => {
  for (const { value: inner, block } of paths) {
    const outer = paths.find(({ value: other }) => other !== inner && trimmed(inner.root) !== trimmed(other.root) && insideOf(inner.root, other.root) && sharesHost(inner.hosts, other.hosts));
    if (outer === undefined) continue;
    const { name } = outer.value;
    block.warn("root", `= ${quote(inner.root)} is inside the root of [[${CLEANUP_PATHS}]] ${quote(name)}, on a machine that both are cleaned on: what is in it goes by this block alone, and ${quote(name)} keeps it.`);
  }
};

/** What [cleanup] and the blocks under it say, over `base`. */
export const readCleanupSettings = (toml: TomlReader, base: Pick<FactorifyConfig, "cleanup">): Pick<FactorifyConfig, "cleanup" | "cleanupPaths" | "cleanupWorktrees"> => {
  const table = toml.table(CLEANUP_TABLE);
  const usual = base.cleanup;
  const at = (field: CleanupNumber, fallback = usual[field]) => readRange(table, CLEANUP_NUMBER_KEYS[field], fallback, CLEANUP_RANGES[field]);
  const minFreeGb = at("minFreeGb");
  const minFreePct = at("minFreePct");
  const runFoldersUnchangedDays = at("runFoldersUnchangedDays");
  const cleanup: CleanupSettings = {
    remove: table.choice("remove", ["always", "when_asked", "never"], usual.remove),
    everyHours: at("everyHours"),
    minFreeGb,
    minFreePct,
    // Never less than where a clean-up starts, or it would stop before it began.
    targetFreeGb: table.number(CLEANUP_NUMBER_KEYS.targetFreeGb, Math.max(usual.targetFreeGb, minFreeGb), between(minFreeGb, CLEANUP_RANGES.targetFreeGb.max)),
    targetFreePct: table.number(CLEANUP_NUMBER_KEYS.targetFreePct, Math.max(usual.targetFreePct, minFreePct), between(minFreePct, CLEANUP_RANGES.targetFreePct.max)),
    runFoldersUnchangedDays,
    runFoldersUnchangedDaysWhenLow: table.number(
      CLEANUP_NUMBER_KEYS.runFoldersUnchangedDaysWhenLow,
      Math.min(usual.runFoldersUnchangedDaysWhenLow, runFoldersUnchangedDays),
      between(UNCHANGED_FLOOR_DAYS, runFoldersUnchangedDays),
    ),
    worktreesEveryHours: at("worktreesEveryHours"),
    lowSpaceEveryMinutes: at("lowSpaceEveryMinutes"),
    lowSpacePasses: at("lowSpacePasses"),
    planMinutes: at("planMinutes"),
    entriesPerPlace: at("entriesPerPlace"),
  };
  const paths = lastOfEach(toml.list(CLEANUP_PATHS), { most: MOST_CLEANUP_PATHS, header: `[[${CLEANUP_PATHS}]]`, keyName: "name" }, readPath);
  warnOfNested(paths);
  const repos = lastOfEach(toml.list(CLEANUP_WORKTREES), { most: MOST_CLEANUP_WORKTREES, header: `[[${CLEANUP_WORKTREES}]]`, keyName: "repo" }, readWorktrees);
  return { cleanup, cleanupPaths: paths.map(({ value }) => value), cleanupWorktrees: repos.map(({ value }) => value) };
};
