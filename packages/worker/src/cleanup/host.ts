/**
 * The machine a worker runs on, as its clean-ups use it. The worker asks the program beside it to look and to remove,
 * asks the control plane which runs are over, and keeps the plan to what can be written down. One clean-up at a time
 * works on a machine, and only the machine that made a plan may carry it out.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Batch,
  bytesToFree,
  choosePlaces,
  chunksOf,
  CLEANUP_LIMITS,
  type CleanupHost,
  type DiskCleanupInput,
  diskPlanOf,
  isLow,
  type KeptPlace,
  mergeTallies,
  type PathRule,
  type Place,
  type Refusal,
  shortPath,
  tallyKept,
  type WorktreeCleanupInput,
  worktreePlanOf,
} from "@factorify/cleanup";
import { runProcess } from "@factorify/provider-core/node";
import { StepContext, StepError } from "@factorify/sdk";
import { Clock, Effect, Result, Schema } from "effect";
import { type Candidate, type DiskLooked, InspectAnswer, type InspectRequest, type LookRepo, type LookRule, type Removed, type WorktreesLooked } from "./inspect-protocol";
import { REMOVING } from "./places";

const PROGRAM = fileURLToPath(new URL("./inspect.ts", import.meta.url));
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** The program may name this many places that may go: more than a plan names, so that it still chooses the oldest. */
const MOST_FROM_PROGRAM = 5_000;
/** No clean-up step takes this long, so a lock that is older was left by one that died. */
const LOCK_STALE_MS = 3 * HOUR_MS;
/** A lock whose holder has not written its process id yet is younger than this. */
const LOCK_BEING_TAKEN_MS = 60_000;
/** A machine whose clock is further off the control plane's than this would tell the age of its files wrongly. */
const MOST_CLOCK_SKEW_MS = 10 * 60_000;
/** The built-in rules: the folders in which runs of this control plane worked, and those of other control planes. */
export const RUN_FOLDERS = "run-folders";
export const OTHER_RUN_FOLDERS = "other-run-folders";

/** What holds for a clean-up under way, by the control plane, which may have changed since it started. */
export interface RemovalCheck {
  /** Whether `remove` under [cleanup] still lets it remove. */
  readonly mayRemove: boolean;
  /** The fingerprints of the rules that config.toml has for this machine now. */
  readonly rules: ReadonlyArray<string>;
  /** The time on the clock of the control plane. */
  readonly nowMs: number;
}

export interface CleanupHostOptions {
  /** The machine's name, as the worker gives it. */
  readonly name: string;
  /** Where runs of this control plane work on this machine, each in a folder named by its run. */
  readonly runFolders: string;
  /** Where the runs of every control plane work, each control plane in a folder of its own. */
  readonly workspaces: string;
  /** Folders that only Factorify's own rules look into. */
  readonly ownFolders: ReadonlyArray<string>;
  /** Shared by the workers of this machine: its id and its lock are kept there. */
  readonly machineFolder: string;
  /** Of these runs, those that are over with all of their tree, or that this control plane does not know. */
  readonly settledRuns: (held: { readonly runId: string; readonly attempt: number }, runIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, StepError>;
  /** What the control plane says holds for the clean-up that this worker holds, now. */
  readonly checkRemoval: (held: { readonly runId: string; readonly attempt: number }) => Effect.Effect<RemovalCheck, StepError>;
  /** How the program that looks and removes is started, when not as the worker was. */
  readonly program?: { readonly bin: string; readonly args: ReadonlyArray<string> };
}

const decodeAnswer = Schema.decodeUnknownResult(Schema.fromJsonString(InspectAnswer));

/** An id of this machine of its own, made once: a host name alone may be shared by two machines. */
const machineIdOf = (folder: string): Effect.Effect<string, StepError> =>
  Effect.try({
    try: () => {
      const file = join(folder, "cleanup-machine-id");
      try {
        const written = readFileSync(file, "utf8").trim();
        if (/^[0-9a-f-]{36}$/.test(written)) return written;
      } catch {
        // Not made yet.
      }
      mkdirSync(folder, { recursive: true });
      const made = randomUUID();
      writeFileSync(file, made, { mode: 0o600 });
      return made;
    },
    catch: (error) => new StepError({ signature: "machine_id_unreadable", message: `The id of this machine cannot be kept in ${folder}: ${String(error)}`, retryable: true }),
  });

const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const ownerOf = (lock: string): number | undefined => {
  try {
    const owner = Number(readFileSync(join(lock, "owner"), "utf8").trim());
    return Number.isInteger(owner) && owner > 0 ? owner : undefined;
  } catch {
    return undefined;
  }
};

/** Takes the lock of the machine, or says that another clean-up holds it. One whose holder died, or that is very old, is taken over. */
const takeLock = (folder: string): Effect.Effect<string, StepError> =>
  Effect.try({
    try: () => {
      const lock = join(folder, "cleanup.lock");
      mkdirSync(folder, { recursive: true });
      try {
        mkdirSync(lock);
      } catch {
        const age = Date.now() - lstatSync(lock).mtimeMs;
        const owner = ownerOf(lock);
        // A holder that has not said who it is yet is taking the lock now.
        const isStale = age > LOCK_STALE_MS || (owner === undefined ? age > LOCK_BEING_TAKEN_MS : !isAlive(owner));
        if (!isStale) return undefined;
        rmSync(lock, { recursive: true, force: true });
        mkdirSync(lock);
      }
      writeFileSync(join(lock, "owner"), String(process.pid));
      return lock;
    },
    catch: (error) => new StepError({ signature: "machine_lock_unreadable", message: `The lock of this machine cannot be kept in ${folder}: ${String(error)}`, retryable: true }),
  }).pipe(Effect.flatMap((lock) => (lock === undefined ? new StepError({ signature: "machine_busy", message: "Another clean-up works on this machine now", retryable: true }) : Effect.succeed(lock))));

/** Work that holds the lock of the machine while it runs. */
const holdingLock = <A>(folder: string, work: Effect.Effect<A, StepError, StepContext>): Effect.Effect<A, StepError, StepContext> =>
  Effect.acquireUseRelease(takeLock(folder), () => work, (lock) => Effect.sync(() => rmSync(lock, { recursive: true, force: true })));

const daysMs = (days: number): number => days * DAY_MS;

/** The rules of a clean-up of the disk, Factorify's own first. */
const rulesOf = (options: CleanupHostOptions, input: DiskCleanupInput): ReadonlyArray<LookRule> => {
  const { unchangedDays, unchangedDaysWhenLow } = input.runFolders;
  const own = { unitDepth: 1, names: ["*"], unchangedMs: daysMs(unchangedDays), unchangedWhenLowMs: daysMs(unchangedDaysWhenLow), keepMarkers: [], isOwn: true };
  return [
    { ...own, name: RUN_FOLDERS, root: options.runFolders, runFolders: true },
    // The folder of this control plane holds the root above, so that rule alone looks into it. Whether the runs of
    // another control plane are over cannot be asked, so space being low does not make their folders go sooner.
    { ...own, name: OTHER_RUN_FOLDERS, root: options.workspaces, runFolders: false, unchangedWhenLowMs: null },
    ...input.paths.map((rule: PathRule): LookRule => ({
      name: rule.name,
      root: rule.root,
      unitDepth: rule.unitDepth,
      names: rule.names,
      unchangedMs: daysMs(rule.unchangedDays),
      unchangedWhenLowMs: rule.unchangedDaysWhenLow === null ? null : daysMs(rule.unchangedDaysWhenLow),
      keepMarkers: rule.keepMarkers,
      runFolders: false,
      isOwn: false,
    })),
  ];
};

const reposOf = (input: WorktreeCleanupInput): ReadonlyArray<LookRepo> =>
  input.repos.map(({ repo, remote, defaultBranch, mergedBy, fetch, minAgeHours, unchangedDays, ignoredMayGo, inside }) => ({
    repo,
    remote,
    defaultBranch,
    mergedBy,
    fetch,
    minAgeMs: minAgeHours * HOUR_MS,
    unchangedMs: daysMs(unchangedDays),
    ignoredMayGo,
    inside,
  }));

/** What the program is given of the worker's environment: where programs are, the home folder and what git needs to fetch. */
const programEnv = (): Record<string, string> => {
  const given: Record<string, string> = { PATH: process.env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C.UTF-8" };
  for (const name of ["HOME", "TMPDIR", "SSH_AUTH_SOCK", "XDG_CONFIG_HOME"]) {
    const value = process.env[name];
    if (value !== undefined) given[name] = value;
  }
  return given;
};

/** Asks the program, which is stopped when it takes longer than `timeoutMs`. */
const ask = (options: CleanupHostOptions, request: InspectRequest, timeoutMs: number) =>
  Effect.gen(function* () {
    let stdout = "";
    // With the worker's own options for Node, which load TypeScript as the worker does.
    const { bin, args } = options.program ?? { bin: process.execPath, args: [...process.execArgv, PROGRAM] };
    const end = yield* runProcess({
      process: { bin, args, env: programEnv(), stdinText: JSON.stringify(request) },
      cwd: "/",
      timeoutMs,
      onStdout: (text) => {
        stdout += text;
      },
    });
    const failed = (why: string) => new StepError({ signature: "cleanup_program_failed", message: `The program that looks at the disk ${why}`, retryable: true });
    if (end === null) return yield* failed("did not start");
    if (end.timedOut) return yield* failed(`took longer than ${Math.round(timeoutMs / 60_000)} minutes, and was stopped`);
    const decoded = decodeAnswer(stdout);
    if (Result.isFailure(decoded)) return yield* failed(`ended with ${end.exitCode} and gave no answer: ${shortPath(end.stderr, CLEANUP_LIMITS.messageChars)}`);
    const answer = decoded.success;
    if (!answer.ok) return yield* failed(`could not do it: ${shortPath(answer.message, CLEANUP_LIMITS.messageChars)}`);
    return answer;
  });

const otherAnswer = (what: string) => Effect.fail(new StepError({ signature: "cleanup_program_failed", message: `The program that looks at the disk answered something else than ${what}` }));

const lookedAtDisk = (answer: InspectAnswer): Effect.Effect<DiskLooked, StepError> => ("diskLooked" in answer ? Effect.succeed(answer.diskLooked) : otherAnswer("what is on the disk"));
const lookedAtWorktrees = (answer: InspectAnswer): Effect.Effect<WorktreesLooked, StepError> =>
  "worktreesLooked" in answer ? Effect.succeed(answer.worktreesLooked) : otherAnswer("which worktrees there are");
const removedBy = (answer: InspectAnswer): Effect.Effect<Removed, StepError> => ("removed" in answer ? Effect.succeed(answer.removed) : otherAnswer("what it removed"));

const minutesMs = (minutes: number): number => minutes * 60_000;

const sumOf = (items: ReadonlyArray<{ readonly bytes: number }>) => ({ count: items.length, bytes: items.reduce((sum, { bytes }) => sum + bytes, 0) });

/** Of the folders of runs, those whose run is not over yet stay. The control plane is asked about a few thousand at a time. */
const withoutOpenRuns = (options: CleanupHostOptions, candidates: ReadonlyArray<Candidate>) =>
  Effect.gen(function* () {
    const { runId, attempt } = yield* StepContext;
    const runIds = candidates.flatMap((candidate) => (candidate.runId === null ? [] : [candidate.runId]));
    const settled = new Set<string>();
    for (const asked of chunksOf(runIds, CLEANUP_LIMITS.runsPerCheck)) for (const over of yield* options.settledRuns({ runId, attempt }, asked)) settled.add(over);
    const stay = candidates.filter((candidate) => candidate.runId !== null && !settled.has(candidate.runId));
    return { go: candidates.filter((candidate) => !stay.includes(candidate)), runOpen: stay.map(({ path, bytes }): KeptPlace => ({ reason: "run_open", bytes, path })) };
  });

/**
 * What the control plane says holds now, and why nothing may be done when the clock of this machine is too far off its
 * own: the age of every file is told by it.
 */
const checked = (options: CleanupHostOptions) =>
  Effect.gen(function* () {
    const { runId, attempt } = yield* StepContext;
    const check = yield* options.checkRemoval({ runId, attempt });
    const offMs = (yield* Clock.currentTimeMillis) - check.nowMs;
    // A time that could not be read is as far off as can be.
    if (Math.abs(offMs) <= MOST_CLOCK_SKEW_MS) return { ...check, skew: undefined };
    const off = Number.isFinite(offMs) ? `${Math.round(Math.abs(offMs) / 60_000)} minutes ${offMs > 0 ? "ahead of" : "behind"}` : "not comparable with";
    const skew: Refusal = { code: "clock_skew", message: `The clock of this machine is ${off} the control plane's, so the age of its files cannot be told. Set its clock right` };
    return { ...check, skew };
  });

const refusedBySkew = (skew: Refusal) => new StepError({ signature: skew.code, message: `Nothing was removed: ${skew.message}` });

/** What a batch removed that did not ask the program, as nothing was left for it. */
const NOTHING_REMOVED: Removed = { removed: { count: 0, bytes: 0 }, kept: [], failed: [], freeBytesAfter: null };

/** The places of a batch that may still go, by what the control plane says now, and why the others stay. */
const stillAllowed = <P extends { readonly path: string; readonly bytes: number }>(check: RemovalCheck, places: ReadonlyArray<P>, fingerprintOf: (place: P) => string | undefined) => {
  if (!check.mayRemove) return { left: [], stay: places.map(({ path, bytes }): KeptPlace => ({ reason: "not_allowed", bytes, path })) };
  const stand = new Set(check.rules);
  // A rule that changed or went since the clean-up started would not have planned what it planned.
  const stands = (place: P) => stand.has(fingerprintOf(place) ?? "");
  return { left: places.filter(stands), stay: places.filter((place) => !stands(place)).map(({ path, bytes }): KeptPlace => ({ reason: "changed", bytes, path })) };
};

/** The fingerprint of the rule of a place in a clean-up of the disk. */
const diskFingerprint = (input: DiskCleanupInput, place: Place): string | undefined =>
  place.rule === RUN_FOLDERS || place.rule === OTHER_RUN_FOLDERS ? input.runFolders.fingerprint : input.paths.find(({ name }) => name === place.rule)?.fingerprint;

/** The run whose folder a place is; none for a folder that was set aside to be deleted. */
const runOf = (place: Place): string | null => (place.rule === RUN_FOLDERS && basename(dirname(place.path)) !== REMOVING ? basename(place.path) : null);

/** What a batch came to, kept short. */
const batchOf = (removed: Removed, more: ReadonlyArray<KeptPlace>): Batch => ({
  removed: removed.removed,
  kept: tallyKept([...removed.kept, ...more]),
  failed: removed.failed.slice(0, CLEANUP_LIMITS.failuresPerBatch).map(({ path, message }) => ({ path: shortPath(path), message: shortPath(message, CLEANUP_LIMITS.messageChars) })),
  failedInAll: removed.failed.length,
  freeBytesAfter: removed.freeBytesAfter,
});

/** Only the machine that made a plan may carry it out: another may have other files at the same paths. */
const sameMachine = (options: CleanupHostOptions, planned: string) =>
  Effect.flatMap(machineIdOf(options.machineFolder), (id) =>
    id === planned ? Effect.void : new StepError({ signature: "plan_elsewhere", message: `This plan was made on another machine than this one, which has the same name "${options.name}". Ask for a new clean-up` }),
  );

const refusedNow = (refused: Removed["refused"]) =>
  refused === undefined ? Effect.void : new StepError({ signature: refused.code, message: `Nothing was removed: ${refused.message}`, retryable: true });

/** The machine of a worker, for its clean-ups. */
export const cleanupHost = (options: CleanupHostOptions): CleanupHost => ({
  name: options.name,

  planDisk: (input) =>
    holdingLock(
      options.machineFolder,
      Effect.gen(function* () {
        const machineId = yield* machineIdOf(options.machineFolder);
        const startedMs = yield* Clock.currentTimeMillis;
        const { skew } = yield* checked(options);
        if (skew !== undefined) return diskPlanOf({ machineId, at: new Date(startedMs).toISOString(), disk: null, low: false, rules: [], kept: [], places: [], removable: { count: 0, bytes: 0 }, refused: skew });
        const request: InspectRequest = {
          command: "disk-look",
          nowMs: startedMs,
          deadlineMs: startedMs + minutesMs(input.planMinutes),
          workerPid: process.pid,
          ownFolders: options.ownFolders,
          rules: rulesOf(options, input),
          space: input.space,
          entriesPerPlace: input.entriesPerPlace,
          mostPlaces: MOST_FROM_PROGRAM,
        };
        const looked = yield* Effect.flatMap(ask(options, request, minutesMs(input.planMinutes + 2)), lookedAtDisk);
        const firstLook = new Set(input.paths.filter(({ firstLook: only }) => only).map(({ name }) => name));
        const { go, runOpen } = yield* withoutOpenRuns(options, looked.candidates);
        const onlyLooked = go.filter(({ rule }) => firstLook.has(rule));
        const may = go.filter(({ rule }) => !firstLook.has(rule));
        const low = isLow(looked.disk, input.space);
        const { chosen, notNeeded } = choosePlaces(may, low ? bytesToFree(looked.disk, input.space) : 0);
        const keptToo = [
          ...runOpen,
          ...onlyLooked.map(({ path, bytes }): KeptPlace => ({ reason: "first_look", bytes, path })),
          ...notNeeded.map(({ path, bytes }): KeptPlace => ({ reason: "not_needed", bytes, path })),
        ];
        return diskPlanOf({
          machineId,
          at: new Date(startedMs).toISOString(),
          disk: looked.disk,
          low,
          rules: looked.rules.map((rule) => ({ ...rule, firstLook: firstLook.has(rule.rule) })),
          kept: mergeTallies([looked.kept, tallyKept(keptToo)]),
          places: chosen.map(({ runId: _runId, ...place }) => place),
          removable: sumOf(may),
          ...(looked.refused ? { refused: looked.refused } : {}),
        });
      }),
    ),

  removeDisk: (plan, places, input) =>
    holdingLock(
      options.machineFolder,
      Effect.gen(function* () {
        yield* sameMachine(options, plan.machineId);
        const { runId, step } = yield* StepContext;
        const check = yield* checked(options);
        if (check.skew !== undefined) return yield* refusedBySkew(check.skew);
        const { left, stay } = stillAllowed(check, places, (place) => diskFingerprint(input, place));
        const { go, runOpen } = yield* withoutOpenRuns(
          options,
          left.map((place) => ({ ...place, runId: runOf(place) })),
        );
        const nowMs = yield* Clock.currentTimeMillis;
        const removed = go.length === 0 ? NOTHING_REMOVED : yield* Effect.flatMap(
          ask(
            options,
            {
              command: "disk-remove",
              nowMs,
              deadlineMs: nowMs + minutesMs(25),
              workerPid: process.pid,
              ownFolders: options.ownFolders,
              rules: rulesOf(options, input),
              space: input.space,
              entriesPerPlace: input.entriesPerPlace,
              places: go.map(({ runId: _runId, ...place }) => place),
              batch: `${runId}-${step}`.replaceAll(/[^\w.-]/g, "_"),
            },
            minutesMs(28),
          ),
          removedBy,
        );
        yield* refusedNow(removed.refused);
        return batchOf(removed, [...stay, ...runOpen]);
      }),
    ),

  planWorktrees: (input) =>
    holdingLock(
      options.machineFolder,
      Effect.gen(function* () {
        const machineId = yield* machineIdOf(options.machineFolder);
        const startedMs = yield* Clock.currentTimeMillis;
        const { skew } = yield* checked(options);
        if (skew !== undefined) return worktreePlanOf({ machineId, at: new Date(startedMs).toISOString(), rules: [], kept: [], worktrees: [], removable: { count: 0, bytes: 0 }, refused: skew });
        const looked = yield* Effect.flatMap(
          ask(
            options,
            { command: "worktrees-look", nowMs: startedMs, deadlineMs: startedMs + minutesMs(input.planMinutes), workerPid: process.pid, ownFolders: options.ownFolders, repos: reposOf(input) },
            minutesMs(input.planMinutes + 2),
          ),
          lookedAtWorktrees,
        );
        const firstLook = new Set(input.repos.filter(({ firstLook: only }) => only).map(({ repo }) => repo));
        const may = looked.worktrees.filter(({ repo }) => !firstLook.has(repo));
        const onlyLooked = looked.worktrees.filter(({ repo }) => firstLook.has(repo)).map(({ path }): KeptPlace => ({ reason: "first_look", bytes: 0, path }));
        return worktreePlanOf({
          machineId,
          at: new Date(startedMs).toISOString(),
          rules: looked.rules.map((rule) => ({ ...rule, firstLook: firstLook.has(rule.rule) })),
          kept: mergeTallies([looked.kept, tallyKept(onlyLooked)]),
          worktrees: may,
          removable: { count: may.length, bytes: 0 },
          ...(looked.refused ? { refused: looked.refused } : {}),
        });
      }),
    ),

  removeWorktrees: (plan, worktrees, input) =>
    holdingLock(
      options.machineFolder,
      Effect.gen(function* () {
        yield* sameMachine(options, plan.machineId);
        const check = yield* checked(options);
        if (check.skew !== undefined) return yield* refusedBySkew(check.skew);
        const { left, stay } = stillAllowed(
          check,
          worktrees.map((worktree) => ({ ...worktree, bytes: 0 })),
          ({ repo }) => input.repos.find((rule) => rule.repo === repo)?.fingerprint,
        );
        const nowMs = yield* Clock.currentTimeMillis;
        const removed =
          left.length === 0
            ? NOTHING_REMOVED
            : yield* Effect.flatMap(
                ask(
                  options,
                  {
                    command: "worktrees-remove",
                    nowMs,
                    deadlineMs: nowMs + minutesMs(25),
                    workerPid: process.pid,
                    ownFolders: options.ownFolders,
                    repos: reposOf(input),
                    worktrees: left.map(({ bytes: _bytes, ...worktree }) => worktree),
                  },
                  minutesMs(28),
                ),
                removedBy,
              );
        yield* refusedNow(removed.refused);
        return batchOf(removed, stay);
      }),
    ),
});
