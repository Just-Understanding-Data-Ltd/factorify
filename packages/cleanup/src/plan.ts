/**
 * What a clean-up of a machine is given, what it plans and what it ends with, without the workflows, for whoever starts
 * one, carries one out or shows one. Each value is bounded: counts, bytes, reasons and a few examples, so that a disk
 * full of files still makes a short record.
 */
import { Schema } from "effect";

/** The factories whose runs are the clean-ups, and the queue they wait in, apart from everybody else's work. */
export const DISK_CLEANUP_FACTORY_ID = "factorify-disk-cleanup";
export const WORKTREE_CLEANUP_FACTORY_ID = "factorify-worktree-cleanup";
export const CLEANUP_QUEUE_ID = "factorify-cleanup";

/** What the worker of a machine offers, so that the steps of its clean-ups are done there and nowhere else. */
export const machineCapability = (host: string): string => `machine:${host}`;

/** The steps of a clean-up: it plans, removes in batches, and says what came of it. */
export const PLAN_STEP = "plan";
export const APPLY_STEP = "apply-";
export const END_STEP = "end";

/** What keeps the values of a clean-up short. A plan that would be longer leaves places for the next clean-up. */
export const CLEANUP_LIMITS = {
  placesPerPlan: 500,
  planChars: 200_000,
  examplesPerReason: 3,
  exampleChars: 300,
  pathChars: 1024,
  placesPerBatch: 100,
  failuresPerBatch: 10,
  messageChars: 1000,
  /** How many folders of runs the control plane is asked about at once. */
  runsPerCheck: 2000,
} as const;

export const CleanupTrigger = Schema.Literals(["schedule", "low_space", "asked"]);
export type CleanupTrigger = typeof CleanupTrigger.Type;

/** Why a place stays. */
export const KeptReason = Schema.Literals([
  "recent",
  "open",
  "keep_marker",
  "run_open",
  "run_unknown",
  "tracked",
  "tracked_unknown",
  "other_disk",
  "too_big",
  "unreadable",
  "odd_name",
  "special_file",
  "read_only",
  "linked",
  "other_rule",
  "first_look",
  "not_needed",
  "over_limit",
  "changed",
  "gone",
  "dirty",
  "ignored_files",
  "unpushed",
  "not_merged",
  "merge_unknown",
  "detached",
  "locked",
  "outside",
  "young",
  "default_branch",
  "git_repo",
  "git_worktree",
  "not_allowed",
]);
export type KeptReason = typeof KeptReason.Type;

/** Why nothing at all of a rule, or of a whole clean-up, is removed: such as a root that is a link, or open files that could not be listed. */
export const Refusal = Schema.Struct({ code: Schema.String, message: Schema.String });
export type Refusal = typeof Refusal.Type;

/** How many places stayed for one reason, with what they hold and a few of them. */
export const Tally = Schema.Struct({ reason: KeptReason, count: Schema.Int, bytes: Schema.Finite, examples: Schema.Array(Schema.String) });
export type Tally = typeof Tally.Type;

export const Counted = Schema.Struct({ count: Schema.Int, bytes: Schema.Finite });
export type Counted = typeof Counted.Type;

/** What a disk holds. Absent when it could not be measured, which never counts as low. */
export const DiskSpace = Schema.Struct({ freeBytes: Schema.Finite, totalBytes: Schema.Finite });
export type DiskSpace = typeof DiskSpace.Type;

/** When space counts as low, and how much a clean-up because of that goes on to free. */
export const SpaceSettings = Schema.Struct({
  minFreeGb: Schema.Finite,
  minFreePct: Schema.Finite,
  targetFreeGb: Schema.Finite,
  targetFreePct: Schema.Finite,
});
export type SpaceSettings = typeof SpaceSettings.Type;

/** A folder whose contents may go, as a clean-up of one machine is given it. */
export const PathRule = Schema.Struct({
  name: Schema.String,
  /** Absolute, or in the home folder as `~/`. The worker finds where it really leads. */
  root: Schema.String,
  unitDepth: Schema.Int,
  names: Schema.Array(Schema.String),
  unchangedDays: Schema.Finite,
  unchangedDaysWhenLow: Schema.NullOr(Schema.Finite),
  keepMarkers: Schema.Array(Schema.String),
  /** What the rule says, as a hash: one that no clean-up of this machine planned before is only planned. */
  fingerprint: Schema.String,
  /** Only planned, so that a person sees what it would remove before it removes anything. */
  firstLook: Schema.Boolean,
});
export type PathRule = typeof PathRule.Type;

export const DiskCleanupInput = Schema.Struct({
  /** The machine, by the name its worker gives. */
  host: Schema.NonEmptyString,
  trigger: CleanupTrigger,
  /** Whether what may go is removed, or only said. */
  apply: Schema.Boolean,
  /** The how-manyth clean-up in a row while space stays low; 1 otherwise. */
  pass: Schema.Int,
  space: SpaceSettings,
  /** The folders in which runs worked, with a fingerprint of what their rule says, as each rule of `paths` has. */
  runFolders: Schema.Struct({ unchangedDays: Schema.Finite, unchangedDaysWhenLow: Schema.Finite, fingerprint: Schema.String }),
  paths: Schema.Array(PathRule),
  planMinutes: Schema.Int,
  entriesPerPlace: Schema.Int,
});
export type DiskCleanupInput = typeof DiskCleanupInput.Type;

/** A place that may go, as it was when it was planned. A place that is not the same file any more is kept. */
export const Place = Schema.Struct({
  rule: Schema.String,
  path: Schema.String,
  bytes: Schema.Finite,
  /** When anything in it last changed, in milliseconds since 1970. */
  newestMs: Schema.Finite,
  /** The device and inode of the folder itself, as decimal text, since an inode may be larger than a number holds. */
  dev: Schema.String,
  ino: Schema.String,
  /** It may go only while space is low. */
  onlyBecauseLow: Schema.Boolean,
});
export type Place = typeof Place.Type;

/** What one rule found. */
export const RuleLook = Schema.Struct({
  rule: Schema.String,
  root: Schema.String,
  firstLook: Schema.Boolean,
  refused: Schema.optionalKey(Refusal),
  seen: Counted,
  removable: Counted,
});
export type RuleLook = typeof RuleLook.Type;

/** What a clean-up of a disk would remove, and why the rest stays, written down before anything goes. */
export const DiskPlan = Schema.Struct({
  /** The machine that planned it, by an id of its own: only it may remove what the plan names. */
  machineId: Schema.String,
  at: Schema.String,
  disk: Schema.NullOr(DiskSpace),
  low: Schema.Boolean,
  rules: Schema.Array(RuleLook),
  kept: Schema.Array(Tally),
  /** What goes, the longest unchanged first. */
  places: Schema.Array(Place),
  /** What might go, also beyond what this plan names. */
  removable: Counted,
  refused: Schema.optionalKey(Refusal),
});
export type DiskPlan = typeof DiskPlan.Type;

/** A repository whose merged worktrees may go, as a clean-up of one machine is given it. */
export const WorktreeRule = Schema.Struct({
  repo: Schema.String,
  remote: Schema.String,
  defaultBranch: Schema.String,
  mergedBy: Schema.Array(Schema.Literals(["tip", "content"])),
  fetch: Schema.Boolean,
  minAgeHours: Schema.Finite,
  unchangedDays: Schema.Finite,
  ignoredMayGo: Schema.Array(Schema.String),
  inside: Schema.Array(Schema.String),
  fingerprint: Schema.String,
  firstLook: Schema.Boolean,
});
export type WorktreeRule = typeof WorktreeRule.Type;

export const WorktreeCleanupInput = Schema.Struct({
  host: Schema.NonEmptyString,
  trigger: CleanupTrigger,
  apply: Schema.Boolean,
  repos: Schema.Array(WorktreeRule),
  planMinutes: Schema.Int,
});
export type WorktreeCleanupInput = typeof WorktreeCleanupInput.Type;

/** A worktree that may go, with the commit and branch it had when it was planned. */
export const Worktree = Schema.Struct({
  repo: Schema.String,
  path: Schema.String,
  branch: Schema.String,
  head: Schema.String,
  /** How it was shown merged. */
  mergedBy: Schema.Literals(["tip", "content"]),
});
export type Worktree = typeof Worktree.Type;

export const WorktreePlan = Schema.Struct({
  machineId: Schema.String,
  at: Schema.String,
  rules: Schema.Array(RuleLook),
  kept: Schema.Array(Tally),
  worktrees: Schema.Array(Worktree),
  removable: Counted,
  refused: Schema.optionalKey(Refusal),
});
export type WorktreePlan = typeof WorktreePlan.Type;

/** What one batch removed, and what it kept after all because it had changed since the plan. */
export const Batch = Schema.Struct({
  removed: Counted,
  kept: Schema.Array(Tally),
  failed: Schema.Array(Schema.Struct({ path: Schema.String, message: Schema.String })),
  failedInAll: Schema.Int,
  freeBytesAfter: Schema.NullOr(Schema.Finite),
});
export type Batch = typeof Batch.Type;

/** What a clean-up ends with, for its record and for `factorify diagnose`. */
export const CleanupEnd = Schema.Struct({
  host: Schema.String,
  trigger: CleanupTrigger,
  /** Whether it was allowed to remove. */
  applied: Schema.Boolean,
  planned: Counted,
  removed: Counted,
  kept: Schema.Array(Tally),
  failed: Schema.Int,
  refused: Schema.optionalKey(Refusal),
  freeBytesBefore: Schema.NullOr(Schema.Finite),
  freeBytesAfter: Schema.NullOr(Schema.Finite),
  /** The new rules that were only planned this time. */
  firstLook: Schema.Array(Schema.String),
  /** The new rules that it could not look with, as its plan or the rule was refused: they stay new. */
  firstLookOwed: Schema.Array(Schema.String),
  /** The fingerprints of the rules that it looked with. A rule is new to a machine until a clean-up that passed did. */
  looked: Schema.Array(Schema.String),
});
export type CleanupEnd = typeof CleanupEnd.Type;

const GB = 1024 ** 3;

/** Space is low below the smaller of the two thresholds. A disk that could not be measured never is, and min_free_gb = 0 never looks. */
export const isLow = (disk: DiskSpace | null, { minFreeGb, minFreePct }: SpaceSettings): boolean =>
  disk !== null && minFreeGb > 0 && disk.totalBytes > 0 && disk.freeBytes < Math.min(minFreeGb * GB, (minFreePct / 100) * disk.totalBytes);

/** How much more must be free before the smaller of the two targets is. */
export const bytesToFree = (disk: DiskSpace | null, { targetFreeGb, targetFreePct }: SpaceSettings): number =>
  disk === null || disk.totalBytes <= 0 ? 0 : Math.max(0, Math.min(targetFreeGb * GB, (targetFreePct / 100) * disk.totalBytes) - disk.freeBytes);

/** A path cut to its end when it is long, since the end says which one it is. */
export const shortPath = (path: string, most: number = CLEANUP_LIMITS.exampleChars): string => (path.length <= most ? path : `...${path.slice(path.length - most + 3)}`);

/** A place that stays, and why. */
export interface KeptPlace {
  readonly reason: KeptReason;
  readonly bytes: number;
  readonly path: string;
}

/** How many places stayed for each reason, in the order the reasons first came up, with a few of each. */
export const tallyKept = (kept: Iterable<KeptPlace>): ReadonlyArray<Tally> => {
  const byReason = new Map<KeptReason, { count: number; bytes: number; examples: Array<string> }>();
  for (const { reason, bytes, path } of kept) {
    const tally = byReason.get(reason) ?? { count: 0, bytes: 0, examples: [] };
    tally.count += 1;
    tally.bytes += bytes;
    if (tally.examples.length < CLEANUP_LIMITS.examplesPerReason) tally.examples.push(shortPath(path));
    byReason.set(reason, tally);
  }
  return [...byReason].map(([reason, { count, bytes, examples }]) => ({ reason, count, bytes, examples }));
};

