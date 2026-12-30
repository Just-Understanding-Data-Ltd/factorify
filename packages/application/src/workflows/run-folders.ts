/**
 * What a worker is told about the working folders on its disk: which it may remove, and how much free disk it
 * has to keep. A folder goes only when every file its run published is where the control plane serves it from,
 * so that nothing of the run is on that disk alone.
 */
import { Cause, Effect } from "effect";
import { foldersThatMayGo, openR2ObjectStream, restingRuns, type RunArtifact } from "@domains/factory-runs";
import type { TidyFolder } from "@factorify/config/schema";
import { type ControlPlaneError, DAY_MS } from "@factorify/runtime";
import type { ControlPlaneDeps } from "../platform/use-case";
import { sourceOfRecorded } from "./artifacts";
import { notify, type NotifyDeps } from "./notify";

type AdviceDeps = NotifyDeps & Pick<ControlPlaneDeps, "db" | "runArtifacts" | "artifactsRoot" | "r2Config">;

/** So many files are looked for in one answer, which a worker waits a minute for. It asks again soon, and by then the folders of this answer are gone. */
const FILES_PER_ANSWER = 400;
/** So many at a time are asked of R2. */
const AT_ONCE = 8;
const ONCE_A_DAY = DAY_MS / 60_000;

export interface RunFolderAdvice {
  /** The folders to remove now. */
  readonly remove: ReadonlyArray<string>;
  /** The folders to remove one by one, in this order, for as long as less than `lowFreeGb` is free. */
  readonly toMakeRoom: ReadonlyArray<string>;
  /** A folder that nothing touched for so many days goes, whatever its run. */
  readonly idleDays: number;
  readonly lowFreeGb: number;
  /** With less free than this the worker takes no new run. */
  readonly minFreeGb: number;
  /** The other folders of its machine that it tidies, as config.toml names them. Where each leads there, and whether that is safe, is the worker's to find. */
  readonly tidy: ReadonlyArray<TidyFolder>;
}

type Kept = "kept" | "missing" | "not known";

/** Whether a file is where the control plane serves it from, at the size its record names. */
const isKept = (deps: AdviceDeps, artifact: RunArtifact): Effect.Effect<Kept> =>
  Effect.gen(function* () {
    const source = yield* sourceOfRecorded(deps, artifact);
    if (source.kind === "record") return "kept" as const;
    if (source.kind === "local") return source.size === artifact.bytes ? ("kept" as const) : ("missing" as const);
    const { status, contentLength } = yield* openR2ObjectStream({ ...source, method: "HEAD" });
    if (status === 404) return "missing" as const;
    return status === 200 && Number(contentLength) === artifact.bytes ? ("kept" as const) : ("not known" as const);
  }).pipe(
    Effect.catchTag("R2S3Error", () => Effect.succeed("not known" as const)),
    // The record names a file that is in neither place.
    Effect.catch(({ code }) => Effect.succeed(code === "not_found" ? ("missing" as const) : ("not known" as const))),
  );

const gb = (free: number): string => `${Math.round(free * 10) / 10} GB`;

/** Tell people when a worker's disk is nearly full, once a day for each worker and each of the two limits. */
const tellOfDisk = (deps: AdviceDeps, workerId: string, freeGb: number, { lowFreeGb, minFreeGb }: Pick<RunFolderAdvice, "lowFreeGb" | "minFreeGb">) => {
  if (minFreeGb > 0 && freeGb < minFreeGb) {
    return notify(deps, {
      kind: "worker_disk_full",
      title: "A worker takes no new runs: its disk is nearly full",
      detail: `The disk of worker ${workerId} has ${gb(freeGb)} free, and [storage] worker_min_free_gb is ${minFreeGb}. Its runs wait in their queues until there is room again. Make room on that machine, or lower the setting.`,
      needsYou: true,
      once: { key: `worker_disk:${workerId}:min`, minutes: ONCE_A_DAY },
    });
  }
  if (lowFreeGb > 0 && freeGb < lowFreeGb) {
    return notify(deps, {
      kind: "worker_disk_low",
      title: "A worker's disk is filling up",
      detail: `The disk of worker ${workerId} has ${gb(freeGb)} free, and [storage] worker_low_free_gb is ${lowFreeGb}. It removes the working folders of runs that are over, oldest first.${minFreeGb > 0 ? ` Below ${minFreeGb} GB it takes no new runs.` : ""} Look at what else fills that disk.`,
      needsYou: true,
      once: { key: `worker_disk:${workerId}:low`, minutes: ONCE_A_DAY },
    });
  }
  return Effect.succeed(false);
};

/** Which of the folders a worker found it may remove, and the limits of free disk it works by. */
export const adviseOnRunFolders = (
  deps: AdviceDeps,
  { workerId, runIds, freeGb }: { readonly workerId: string; readonly runIds: ReadonlyArray<string>; readonly freeGb: number },
  now: Date,
): Effect.Effect<RunFolderAdvice, ControlPlaneError> =>
  Effect.gen(function* () {
    const { storage, tidyFolders: tidy } = deps.configStore.getConfig();
    const { runFolderMinutesAfterEnd, runFolderMinutesWhileWaiting, runFolderIdleDays: idleDays, workerLowFreeGb: lowFreeGb, workerMinFreeGb: minFreeGb } = storage;
    const limits = { idleDays, lowFreeGb, minFreeGb, tidy };
    yield* tellOfDisk(deps, workerId, freeGb, limits).pipe(Effect.catchCause((cause) => Effect.logWarning("Could not tell of a full disk", Cause.pretty(cause))));

    const resting = yield* restingRuns(deps.db.orm, runIds);
    const { due, toMakeRoom } = foldersThatMayGo(resting, { minutesAfterEnd: runFolderMinutesAfterEnd, minutesWhileWaiting: runFolderMinutesWhileWaiting }, now);

    let looked = 0;
    /** Of these runs, in their order, those whose published files are all kept. It ends when enough files were looked for. */
    const withFilesKept = (ids: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const safe: Array<string> = [];
        for (const runId of ids) {
          if (looked >= FILES_PER_ANSWER) break;
          const files = yield* deps.runArtifacts.listForRun(runId);
          looked += files.length;
          const found = yield* Effect.forEach(files, (file) => Effect.map(isKept(deps, file), (kept) => ({ kept, file })), { concurrency: AT_ONCE });
          const missing = found.filter(({ kept }) => kept === "missing").map(({ file }) => file.filename);
          if (missing.length > 0) {
            yield* notify(deps, {
              runId,
              kind: "published_file_missing",
              title: "A published file is not where it was kept",
              detail: `Run ${runId} published ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}, and the control plane does not find ${missing.length === 1 ? "it" : "them"} in the artifacts folder or in R2. The run's working folder on its worker stays, in case the file is still there.`,
              needsYou: true,
              once: { key: `published_file_missing:${runId}`, minutes: ONCE_A_DAY },
            });
          }
          if (found.every(({ kept }) => kept === "kept")) safe.push(runId);
        }
        return safe;
      });

    const remove = yield* withFilesKept(due);
    const isLow = lowFreeGb > 0 && freeGb < lowFreeGb;
    const makeRoom = isLow ? yield* withFilesKept(toMakeRoom) : [];
    // Looking for the files took a while. A run that a worker took up again meanwhile keeps its folder.
    const still = new Set((yield* restingRuns(deps.db.orm, [...remove, ...makeRoom])).map(({ id }) => id));
    return { remove: remove.filter((id) => still.has(id)), toMakeRoom: makeRoom.filter((id) => still.has(id)), ...limits };
  });
