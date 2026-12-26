import { CleanupEndedSchema } from "@domains/factory-runs/api";
import { CLEANUP_LIMITS } from "@factorify/cleanup/plan";
import { CleanupPathConfigSchema, CleanupRemoveSchema, CleanupSettingsSchema, CleanupWorktreesConfigSchema, MergedBySchema } from "@factorify/config/schema";
import { Schema } from "effect";
import { contract, DELETE, Done, READ, WRITE, WRITE_IDEMPOTENT } from "../../platform/contract";

const Kind = Schema.Literals(["disk", "worktrees"]).annotate({ description: "What is cleaned up: the disk, by the folders of runs and [[cleanup_paths]], or the merged git worktrees of [[cleanup_worktrees]]." });

const LastCleanup = Schema.Struct({
  runId: Schema.String,
  at: Schema.String.annotate({ description: "When what it came to was written down." }),
  ...CleanupEndedSchema.fields,
});

const Machine = Schema.Struct({
  host: Schema.String,
  freeGb: Schema.NullOr(Schema.Finite).annotate({ description: "What its disk had free when its worker last said. Null when that worker could not measure it." }),
  totalGb: Schema.NullOr(Schema.Finite),
  isLow: Schema.Boolean.annotate({ description: "Whether space is low by min_free_gb and min_free_pct." }),
  underWay: Schema.NullOr(Schema.Struct({ runId: Schema.String, kind: Kind })).annotate({ description: "The clean-up that works on it now." }),
  lastDisk: Schema.NullOr(LastCleanup),
  lastWorktrees: Schema.NullOr(LastCleanup),
});

const Standing = Schema.Struct({
  settings: CleanupSettingsSchema,
  paths: Schema.Array(CleanupPathConfigSchema),
  worktrees: Schema.Array(CleanupWorktreesConfigSchema),
  machines: Schema.Array(Machine).annotate({ description: "Every machine whose worker is online and can clean it up." }),
});

export const getCleanups = contract({
  id: "cleanups.get",
  summary: "Read the clean-up settings of config.toml, and for each machine what its disk has free and what its last clean-ups came to.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/cleanups" },
  input: Schema.Struct({}),
  output: Standing,
});

export const startCleanup = contract({
  id: "cleanups.start",
  summary: "Clean up a machine now: it plans first, and with apply also removes what may go.",
  details:
    "Without apply it only says what it would remove and why the rest stays. Apply is refused while remove = \"never\" under [cleanup]. One clean-up at a time works on a machine, so one that is under way is answered instead. It waits until a worker on the machine takes it. Follow it with `pnpm factorify cp runs.entries --runId <runId>`.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/cleanups", otherStatuses: { 409: "A clean-up of that machine is under way; its run is named" } },
  input: Schema.Struct({
    host: Schema.NonEmptyString.pipe(Schema.check(Schema.isMaxLength(200))).annotate({ description: "The machine, by the host name its worker gives." }),
    kind: Kind,
    apply: Schema.optionalKey(Schema.Boolean).annotate({ description: "Remove what may go, and not only plan. Off unless given." }),
  }),
  output: Schema.Struct({ runId: Schema.String, host: Schema.String, kind: Kind, apply: Schema.Boolean, notice: Schema.NullOr(Schema.String).annotate({ description: "Why it may wait." }) }),
  // With apply it removes files, and it costs nothing: no agent takes part in a clean-up.
  effects: { ...WRITE, destructive: true },
});

const number = Schema.optionalKey(Schema.Finite);

export const setCleanupSettings = contract({
  id: "cleanups.setSettings",
  summary: "Change the [cleanup] settings in config.toml, for the next clean-up on.",
  details: "What is left out stays as it is. A value that config.toml would not take as it is, such as one beyond its range, is refused, and the answer says what config.toml would use instead. If the file cannot be written, nothing changes.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/cleanups/settings" },
  input: Schema.Struct({
    remove: Schema.optionalKey(CleanupRemoveSchema),
    everyHours: number,
    minFreeGb: number,
    minFreePct: number,
    targetFreeGb: number,
    targetFreePct: number,
    runFoldersUnchangedDays: number,
    runFoldersUnchangedDaysWhenLow: number,
    worktreesEveryHours: number,
    lowSpaceEveryMinutes: number,
    lowSpacePasses: number,
    planMinutes: number,
    entriesPerPlace: number,
  }),
  output: CleanupSettingsSchema,
  effects: WRITE_IDEMPOTENT,
});

const texts = (description: string) => Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description });

export const putCleanupPath = contract({
  id: "cleanups.putPath",
  summary: "Add a folder whose contents may go to config.toml, as [[cleanup_paths]], or change the one of that name.",
  details:
    "Its first clean-up that starts by itself only plans, so that you can see what it would remove. What would make config.toml warn, such as a root that is the home folder, is refused. The worker checks again where the root really leads, and keeps away from system folders, home folders and Factorify's own.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/cleanups/paths/:name" },
  input: Schema.Struct({
    name: Schema.String,
    root: Schema.String.annotate({ description: "Absolute, or in the home folder of the machine as ~/." }),
    hosts: Schema.Array(Schema.String).annotate({ description: 'The machines it holds for, by their host names, or ["*"] for every one.' }),
    unitDepth: Schema.optionalKey(Schema.Finite).annotate({ description: "Each entry this many levels below the root is one place, which goes whole. 1 unless given." }),
    names: texts('Patterns with * and ? that the name of a place must match. ["*"] unless given.'),
    unchangedDays: Schema.Finite.annotate({ description: "A place goes once nothing in it changed for this many days." }),
    unchangedDaysWhenLow: Schema.optionalKey(Schema.NullOr(Schema.Finite)).annotate({ description: "Sooner, while space is low. Null or left out waits as long as ever." }),
    keepMarkers: texts("File names that keep a place, besides KEEP."),
  }),
  output: CleanupPathConfigSchema,
  effects: WRITE_IDEMPOTENT,
});

export const removeCleanupPath = contract({
  id: "cleanups.removePath",
  summary: "Take a folder out of the clean-ups, by the name it has in config.toml.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/cleanups/paths/:name", otherStatuses: { 404: "No [[cleanup_paths]] block has that name" } },
  input: Schema.Struct({ name: Schema.String }),
  output: Done,
  effects: DELETE,
});

export const putCleanupWorktrees = contract({
  id: "cleanups.putWorktrees",
  summary: "Add a git repository whose merged worktrees may go to config.toml, as [[cleanup_worktrees]], or change the one for it.",
  details:
    "A worktree goes only when git status is clean, every ignored file in it is one that ignoredMayGo names, all of its branch is on the remote, and the branch is merged by mergedBy. git itself removes it, without --force, and no branch is deleted.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/cleanups/worktrees" },
  input: Schema.Struct({
    repo: Schema.String.annotate({ description: "The repository's main checkout: absolute, or ~/." }),
    hosts: Schema.Array(Schema.String),
    remote: Schema.optionalKey(Schema.String).annotate({ description: '"origin" unless given.' }),
    defaultBranch: Schema.optionalKey(Schema.String).annotate({ description: "What a branch must be merged into. Empty or left out asks the remote." }),
    mergedBy: Schema.optionalKey(Schema.Array(MergedBySchema)).annotate({ description: '"tip": its last commit is there; "content": all of its changes are, as after a squash merge. Both unless given.' }),
    fetch: Schema.optionalKey(Schema.Boolean).annotate({ description: "Fetch from the remote first. Off unless given." }),
    minAgeHours: Schema.optionalKey(Schema.Finite).annotate({ description: "24 unless given." }),
    unchangedDays: Schema.optionalKey(Schema.Finite).annotate({ description: "3 unless given." }),
    ignoredMayGo: texts("Ignored files and folders that may go with a worktree. Those that are made again by a command, unless given."),
    inside: texts("Only worktrees in these folders, when given."),
  }),
  output: CleanupWorktreesConfigSchema,
  effects: WRITE_IDEMPOTENT,
});

export const removeCleanupWorktrees = contract({
  id: "cleanups.removeWorktrees",
  summary: "Take a git repository out of the clean-ups of worktrees.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/cleanups/worktrees", otherStatuses: { 404: "No [[cleanup_worktrees]] block is for that repository" } },
  input: Schema.Struct({ repo: Schema.String.annotate({ description: "The repository's main checkout, as config.toml names it." }) }),
  output: Done,
  effects: DELETE,
});

export const checkRuns = contract({
  id: "cleanups.checkRuns",
  summary: "Of the runs whose folders a clean-up found, name those whose folders may go: over with all of their tree, or unknown to this control plane.",
  details: "For the worker that holds the clean-up. A run whose id differs from another's only in case shares its folder on some disks, and stays.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/cleanups/check-runs", otherStatuses: { 409: "The worker does not hold this clean-up, or a person has stopped it" } },
  input: Schema.Struct({
    workerId: Schema.String,
    runId: Schema.String.annotate({ description: "The clean-up that asks." }),
    attempt: Schema.Finite,
    runIds: Schema.Array(Schema.String).pipe(Schema.check(Schema.isMaxLength(CLEANUP_LIMITS.runsPerCheck))),
  }),
  output: Schema.Struct({ settled: Schema.Array(Schema.String) }),
  effects: READ,
});

export const checkRemoval = contract({
  id: "cleanups.checkRemoval",
  summary: "Say whether the clean-up that a worker holds may still remove, which of its rules still stand, and the time of the control plane.",
  details:
    "For the worker that holds the clean-up, when it plans and before each batch. `rules` are the fingerprints of the rules that config.toml has for its machine now: what a rule that changed or went since the clean-up started planned stays. A worker whose clock is more than 10 minutes off `at` plans and removes nothing.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/:workerId/cleanups/check-removal", otherStatuses: { 409: "The worker does not hold this clean-up, or a person has stopped it" } },
  input: Schema.Struct({
    workerId: Schema.String,
    runId: Schema.String.annotate({ description: "The clean-up that asks." }),
    attempt: Schema.Finite,
  }),
  output: Schema.Struct({
    mayRemove: Schema.Boolean.annotate({ description: "Whether remove under [cleanup] still lets it remove." }),
    rules: Schema.Array(Schema.String).annotate({ description: "The fingerprints of the rules that config.toml has for its machine now." }),
    at: Schema.String.annotate({ description: "The time of the control plane." }),
  }),
  effects: READ,
});

export const contracts = [getCleanups, startCleanup, setCleanupSettings, putCleanupPath, removeCleanupPath, putCleanupWorktrees, removeCleanupWorktrees, checkRuns, checkRemoval] as const;
