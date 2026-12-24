/**
 * Moves the finished files of closed runs from the artifacts folder to R2, when `[storage]
 * move_local_files_to_r2` asks for it, and once a day clears what was cut short in that folder. It runs
 * beside the maintenance sweeps rather than as one of them, because an upload may take minutes and stale
 * workers must not wait for it.
 */
import { type Dirent, existsSync, realpathSync } from "node:fs";
import { readdir, rm, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { Cause, Clock, Effect, Schedule } from "effect";
import {
  isPartial,
  isPublishedFolder,
  listSettledRuns,
  moveLocalFile,
  publishedFileAt,
  publishedPath,
  removeEmptiedFolders,
} from "@domains/factory-runs";
import { type ControlPlaneError, DAY_MS, isRecent, refuse } from "@factorify/runtime";
import type { ControlPlaneDeps } from "../platform/use-case";
import { notify, type NotifyDeps } from "./notify";

type MoverDeps = NotifyDeps & Pick<ControlPlaneDeps, "db" | "instrumentation" | "artifactsRoot" | "r2Config">;

/** A pass ends after this many files or bytes, so that its event comes soon and a new setting counts. */
const FILES_PER_PASS = 50;
const BYTES_PER_PASS = 4 * 1024 ** 3;
/** A worker whose run was just stopped may still be copying a file. */
const QUIET_MS = 10 * 60_000;
/** How long to leave R2 alone after it failed. */
const R2_PAUSE_MS = 10 * 60_000;
const TOLD_PROBLEMS = 10;

const diskError = (why: string) => refuse("external_error", `Could not read the artifacts folder: ${why}`);

/** What is in a folder; nothing when it has gone. */
const entriesOf = (folder: string): Effect.Effect<ReadonlyArray<Dirent>, ControlPlaneError> =>
  Effect.suspend(() => (existsSync(folder) ? Effect.tryPromise({ try: () => readdir(folder, { withFileTypes: true }), catch: (err) => diskError(String(err)) }) : Effect.succeed([])));

/** The folders among them. A link is neither a folder nor a file here, so none is followed. */
const folderNames = (entries: ReadonlyArray<Dirent>) => entries.filter((entry) => entry.isDirectory()).map(({ name }) => name);

const freeGb = (folder: string): Effect.Effect<number, ControlPlaneError> =>
  Effect.map(Effect.tryPromise({ try: () => statfs(folder), catch: (err) => diskError(String(err)) }), ({ bavail, bsize }) => (bavail * bsize) / 1024 ** 3);

/**
 * Delete what uploads and copies that a kill cut short have left. One that changed within a day may still go on. Its
 * ctime says so: its mtime may be that of the file it is a copy of.
 */
const removeCutShort = (root: string, now: Date) =>
  Effect.gen(function* () {
    const inside = (path: string) => Effect.orElseSucceed(entriesOf(path), (): ReadonlyArray<Dirent> => []);
    for (const runId of folderNames(yield* inside(root))) {
      for (const folder of folderNames(yield* inside(join(root, runId))).filter(isPublishedFolder)) {
        for (const { name } of (yield* inside(join(root, runId, folder))).filter((entry) => entry.isFile() && isPartial(entry.name))) {
          const path = join(root, runId, folder, name);
          yield* Effect.ignore(Effect.tryPromise(() => stat(path).then(({ ctimeMs }) => (ctimeMs < now.getTime() - DAY_MS ? rm(path) : undefined))));
        }
      }
    }
  });

interface Tally {
  movedFiles: number;
  movedBytes: number;
  refusedFiles: number;
  failedFiles: number;
  readonly problems: Array<string>;
}

/**
 * One pass over the artifacts folder, each time it is called. It takes the files of closed runs, the
 * one closed longest ago first: those past the configured age and, while the disk has less room than
 * the configured minimum, any. Only a file it did not try before, or tried over a day ago, is tried.
 */
export const makeLocalFileMover = (deps: MoverDeps): ((now: Date) => Effect.Effect<void, ControlPlaneError>) => {
  /** Files that could not be moved, by path, and when that was. */
  const setAside = new Map<string, number>();
  let clearedAt: number | undefined;
  let r2FailedAt: number | undefined;
  let saidR2IsMissing = false;

  const tell = (key: string, title: string, detail: string) =>
    notify(deps, { kind: "local_files_not_moved", title, detail, needsYou: true, once: { key: `local_files:${key}`, minutes: DAY_MS / 60_000 } }).pipe(Effect.andThen(Effect.logWarning(`${title}: ${detail}`)));

  const report = (root: string, tally: Tally, now: Date) =>
    Effect.gen(function* () {
      const { problems, ...counts } = tally;
      if (counts.movedFiles + counts.refusedFiles + counts.failedFiles === 0) return;
      yield* deps.instrumentation.emit({
        eventType: "local_files_moved",
        actor: "system:local-files",
        occurredAt: now.toISOString(),
        payload: { ...counts, freeGb: Math.round((yield* freeGb(root)) * 10) / 10, problems: problems.length > 0 ? problems.join("\n") : null },
      });
      if (problems.length === 0) return;
      yield* tell(counts.failedFiles > 0 ? "r2" : "refused", "Finished files were left on the disk", problems.join("\n"));
    });

  const movePass = (root: string, r2: NonNullable<MoverDeps["r2Config"]>, now: Date, tally: Tally) =>
    Effect.gen(function* () {
      const { localFilesMaxAgeDays, localFilesMinFreeGb } = deps.configStore.getConfig().storage;
      const oldBefore = new Date(now.getTime() - localFilesMaxAgeDays * DAY_MS).toISOString();
      const quietSince = new Date(now.getTime() - QUIET_MS);
      const mayMove = (closedAt: string) =>
        closedAt < oldBefore || localFilesMinFreeGb === 0 ? Effect.succeed(closedAt < oldBefore) : Effect.map(freeGb(root), (free) => free < localFilesMinFreeGb);

      const leaveAlone = (path: string, reason: string) => {
        setAside.set(path, now.getTime());
        if (tally.problems.length < TOLD_PROBLEMS) tally.problems.push(`${path}: ${reason}`);
      };
      /** What is in one folder of a run. One that cannot be read must not hold the others up. */
      const contents = (path: string) =>
        isRecent(setAside.get(path), DAY_MS, now)
          ? Effect.succeed([])
          : entriesOf(join(root, path)).pipe(
              Effect.catch(({ message }) =>
                Effect.sync((): ReadonlyArray<Dirent> => {
                  leaveAlone(path, message);
                  tally.refusedFiles += 1;
                  return [];
                }),
              ),
            );

      const runs = yield* listSettledRuns(deps.db.orm, folderNames(yield* entriesOf(root)));
      for (const { id: runId, closedAt } of runs) {
        const folders = folderNames(yield* contents(runId)).filter(isPublishedFolder);
        for (const folder of folders) {
          for (const entry of yield* contents(`${runId}/${folder}`)) {
            const file = entry.isFile() ? publishedFileAt(`${runId}/${folder}/${entry.name}`) : undefined;
            if (!file) continue;
            const path = publishedPath(file);
            if (isRecent(setAside.get(path), DAY_MS, now)) continue;
            if (tally.movedFiles + tally.refusedFiles >= FILES_PER_PASS || tally.movedBytes >= BYTES_PER_PASS) return;
            // The runs after this one closed later still.
            if (!(yield* mayMove(closedAt))) return;
            const outcome = yield* moveLocalFile(deps.db.orm, { root, file, r2, quietSince });
            if (outcome.kind === "skipped") continue;
            if (outcome.kind === "moved") {
              tally.movedFiles += 1;
              tally.movedBytes += outcome.bytes;
              continue;
            }
            leaveAlone(path, outcome.reason);
            if (outcome.kind === "failed") {
              tally.failedFiles += 1;
              r2FailedAt = now.getTime();
              return;
            }
            tally.refusedFiles += 1;
          }
        }
        if (yield* mayMove(closedAt)) {
          yield* removeEmptiedFolders(deps.db.orm, { root, runId, folders });
        }
      }
    });

  return (now) =>
    Effect.gen(function* () {
      const { r2Config, artifactsRoot } = deps;
      if (!isRecent(clearedAt, DAY_MS, now)) {
        clearedAt = now.getTime();
        yield* removeCutShort(artifactsRoot, now);
      }
      if (!deps.configStore.getConfig().storage.moveLocalFilesToR2) return;
      if (!r2Config) {
        if (saidR2IsMissing) return;
        saidR2IsMissing = true;
        return yield* tell(
          "no_r2",
          "Finished files stay on the disk",
          "[storage] move_local_files_to_r2 is on, but this control plane has no R2. Set R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, or turn it off.",
        );
      }
      if (isRecent(r2FailedAt, R2_PAUSE_MS, now) || !existsSync(artifactsRoot)) return;
      const root = yield* Effect.try({ try: () => realpathSync(artifactsRoot), catch: (err) => diskError(String(err)) });
      const tally: Tally = { movedFiles: 0, movedBytes: 0, refusedFiles: 0, failedFiles: 0, problems: [] };
      // Also when the control plane stops in the middle of a pass, since the files have moved all the same.
      yield* movePass(root, r2Config, now, tally).pipe(Effect.ensuring(report(root, tally, now).pipe(Effect.catchCause((cause) => Effect.logWarning("Could not record moved files", Cause.pretty(cause))))));
    });
};

/** Pass after pass for as long as it runs, each a while after the last has ended, so there are never two at once. */
export const runLocalFileMover = (deps: MoverDeps) =>
  Effect.suspend(() => {
    const pass = makeLocalFileMover(deps);
    return Effect.flatMap(Clock.currentTimeMillis, (now) => pass(new Date(now))).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Could not move local files to R2", Cause.pretty(cause))),
      Effect.repeat(Schedule.spaced("1 minute")),
    );
  });
