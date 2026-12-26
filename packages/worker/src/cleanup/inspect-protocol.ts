/**
 * What the worker asks the program that looks at its disk, and what that answers, each as one JSON text. The program
 * runs by itself, so that a disk that hangs stops it and not the worker. Node runs it as it is, so this module and
 * those it imports name their files in full.
 */
import { Counted, DiskSpace, KeptReason, Place, Refusal, RuleLook, SpaceSettings, Tally, Worktree } from "@factorify/cleanup/plan";
import { Schema } from "effect";

/** A folder whose contents may go, as the program looks at it, with its times in milliseconds. */
export const LookRule = Schema.Struct({
  name: Schema.String,
  /** Absolute, or in the home folder as `~/`. */
  root: Schema.String,
  unitDepth: Schema.Int,
  names: Schema.Array(Schema.String),
  unchangedMs: Schema.Finite,
  unchangedWhenLowMs: Schema.NullOr(Schema.Finite),
  keepMarkers: Schema.Array(Schema.String),
  /** Its places are named by their runs: one goes only once the control plane says that its run is over. */
  runFolders: Schema.Boolean,
  /** One of Factorify's own, which may look inside the folders that it keeps for itself. */
  isOwn: Schema.Boolean,
});
export type LookRule = typeof LookRule.Type;

/** What every look and removal is told besides. */
const Given = {
  nowMs: Schema.Finite,
  /** After this it plans with what it saw, or removes no more. */
  deadlineMs: Schema.Finite,
  /** The worker, which must be among the processes whose open files it sees, or it trusts none of them. */
  workerPid: Schema.Int,
  /** Folders of Factorify's own, which only its own rules look into. */
  ownFolders: Schema.Array(Schema.String),
};

export const DiskLook = Schema.Struct({
  command: Schema.Literal("disk-look"),
  ...Given,
  rules: Schema.Array(LookRule),
  space: SpaceSettings,
  entriesPerPlace: Schema.Int,
  /** It answers no more places than this, the longest unchanged first. */
  mostPlaces: Schema.Int,
});
export type DiskLook = typeof DiskLook.Type;

export const DiskRemove = Schema.Struct({
  command: Schema.Literal("disk-remove"),
  ...Given,
  rules: Schema.Array(LookRule),
  space: SpaceSettings,
  entriesPerPlace: Schema.Int,
  places: Schema.Array(Place),
  /** The folder of this batch under `.factorify-removing`, so that one that was cut short is finished by the same batch. */
  batch: Schema.String,
});
export type DiskRemove = typeof DiskRemove.Type;

/** A repository whose merged worktrees may go, as the program looks at it. */
export const LookRepo = Schema.Struct({
  repo: Schema.String,
  remote: Schema.String,
  defaultBranch: Schema.String,
  mergedBy: Schema.Array(Schema.Literals(["tip", "content"])),
  fetch: Schema.Boolean,
  minAgeMs: Schema.Finite,
  unchangedMs: Schema.Finite,
  ignoredMayGo: Schema.Array(Schema.String),
  inside: Schema.Array(Schema.String),
});
export type LookRepo = typeof LookRepo.Type;

export const WorktreesLook = Schema.Struct({ command: Schema.Literal("worktrees-look"), ...Given, repos: Schema.Array(LookRepo) });
export type WorktreesLook = typeof WorktreesLook.Type;

export const WorktreesRemove = Schema.Struct({ command: Schema.Literal("worktrees-remove"), ...Given, repos: Schema.Array(LookRepo), worktrees: Schema.Array(Worktree) });
export type WorktreesRemove = typeof WorktreesRemove.Type;

export const InspectRequest = Schema.Union([DiskLook, DiskRemove, WorktreesLook, WorktreesRemove]);
export type InspectRequest = typeof InspectRequest.Type;

/** A place that may go, with the run it is the folder of. */
export const Candidate = Schema.Struct({ ...Place.fields, runId: Schema.NullOr(Schema.String) });
export type Candidate = typeof Candidate.Type;

export const DiskLooked = Schema.Struct({
  disk: Schema.NullOr(DiskSpace),
  rules: Schema.Array(RuleLook),
  candidates: Schema.Array(Candidate),
  kept: Schema.Array(Tally),
  refused: Schema.optionalKey(Refusal),
});
export type DiskLooked = typeof DiskLooked.Type;

export const WorktreesLooked = Schema.Struct({
  rules: Schema.Array(RuleLook),
  worktrees: Schema.Array(Worktree),
  kept: Schema.Array(Tally),
  refused: Schema.optionalKey(Refusal),
});
export type WorktreesLooked = typeof WorktreesLooked.Type;

/** What a removal came to: what went, and what stayed after all because it had changed or could not go. */
export const Removed = Schema.Struct({
  removed: Counted,
  kept: Schema.Array(Schema.Struct({ reason: KeptReason, bytes: Schema.Finite, path: Schema.String })),
  failed: Schema.Array(Schema.Struct({ path: Schema.String, message: Schema.String })),
  freeBytesAfter: Schema.NullOr(Schema.Finite),
  refused: Schema.optionalKey(Refusal),
});
export type Removed = typeof Removed.Type;

/** Whatever the program answers, or why it could not. */
export const InspectAnswer = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), diskLooked: DiskLooked }),
  Schema.Struct({ ok: Schema.Literal(true), worktreesLooked: WorktreesLooked }),
  Schema.Struct({ ok: Schema.Literal(true), removed: Removed }),
  Schema.Struct({ ok: Schema.Literal(false), message: Schema.String }),
]);
export type InspectAnswer = typeof InspectAnswer.Type;
