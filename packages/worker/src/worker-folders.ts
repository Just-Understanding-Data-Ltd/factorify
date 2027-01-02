/**
 * Run-folder maintenance, disk headroom checks, and configured tidy-folder passes for a worker.
 */
import { runFoldersOf } from "@factorify/application/control-plane/worker";
import { Effect } from "effect";
import { DEFAULT_AGENT_WORKSPACE_ROOT } from "./agent-bridge";
import type { ControlPlaneClient } from "./client";
import { clearRunFolders, freeGbOf, type RunFolderAdvice, runFoldersIn, sweepIdleFolders, UNADVISED } from "./run-folders";
import type { WorkerRuntimeConfig } from "./runtime-config";
import { oneAtATime, tidyFolders } from "./tidy-folders";

/** How often the worker asks which of its run folders may go, unless it is told otherwise. */
const TIDY_EVERY_MS = 5 * 60_000;
/** The control plane is asked about so many folders at a time. */
const MOST_FOLDERS = 5000;

export interface FolderMaintainerOptions {
  readonly controlPlaneUrl: string;
  readonly client: ControlPlaneClient;
  readonly runtime: WorkerRuntimeConfig;
  readonly tidyIntervalMs: number | undefined;
  readonly isDraining: () => boolean;
  readonly isRunInUse: (runId: string) => boolean;
  readonly runPromise: (work: Effect.Effect<void>) => Promise<void>;
  readonly runAside: (work: Effect.Effect<void>) => void;
}

const formatTidySummary = (removed: ReadonlyArray<{ readonly bytes: number }>, archivedCount: number): string => {
  const gb = Math.round((removed.reduce((sum, { bytes }) => sum + bytes, 0) / 1024 ** 3) * 10) / 10;
  const noun = removed.length === 1 ? "thing" : "things";
  const suffix = archivedCount > 0 ? `, ${archivedCount} of them kept in the bucket first` : "";
  return `Tidied ${removed.length} ${noun} (${gb} GB) out of the folders that config.toml names${suffix}`;
};

export const makeFolderMaintainer = (opts: FolderMaintainerOptions) => {
  const runFolders = runFoldersOf(DEFAULT_AGENT_WORKSPACE_ROOT, opts.controlPlaneUrl);
  const tidyEveryMs = opts.tidyIntervalMs ?? TIDY_EVERY_MS;
  const startTidying = oneAtATime(opts.runAside);
  const startClearing = oneAtATime((work) => void opts.runPromise(work));

  const state: {
    folders: RunFolderAdvice;
    saidDiskIsFull: boolean;
    saidOfTidying: ReadonlySet<string>;
    tidiedAt: number;
  } = {
    folders: UNADVISED,
    saidDiskIsFull: false,
    saidOfTidying: new Set(),
    tidiedAt: Date.now(),
  };

  const askAboutFolders = Effect.gen(function* () {
    const found = { runIds: runFoldersIn(runFolders).slice(0, MOST_FOLDERS), freeGb: freeGbOf(runFolders) };
    // A control plane from before it could say leaves the lists empty, and so does one that does not answer.
    state.folders = yield* opts.client.runFolders(found).pipe(
      Effect.map(({ tidy = [], ...advice }) => ({ ...advice, tidy })),
      Effect.catch(() => Effect.succeed({ ...state.folders, remove: [], toMakeRoom: [] })),
    );
  });

  const clearFolders = Effect.gen(function* () {
    const cleared = yield* clearRunFolders({
      root: runFolders,
      advice: state.folders,
      inUse: opts.isRunInUse,
      freeGb: () => freeGbOf(runFolders),
    });
    const idle = sweepIdleFolders({
      own: runFolders,
      shared: DEFAULT_AGENT_WORKSPACE_ROOT,
      idleDays: state.folders.idleDays,
      now: Date.now(),
    });
    if (cleared.length + idle.length > 0) {
      yield* Effect.log(`Removed ${cleared.length + idle.length} run folders, and ${Math.round(freeGbOf(runFolders))} GB are free`);
    }
  });

  const tidyNamedFolders = Effect.gen(function* () {
    const { removed, archived, warnings } = yield* tidyFolders({
      rules: state.folders.tidy,
      r2: opts.runtime.r2,
      apart: opts.runtime.artifactsRoot === undefined ? [] : [opts.runtime.artifactsRoot],
    });
    for (const warning of warnings.filter((one) => !state.saidOfTidying.has(one))) {
      yield* Effect.logWarning(warning);
    }
    state.saidOfTidying = new Set(warnings);
    if (removed.length > 0) yield* Effect.log(formatTidySummary(removed, archived.length));
  }).pipe(Effect.catchDefect((defect) => Effect.logWarning("Could not tidy the folders that config.toml names", String(defect))));

  const tidyTheRest = Effect.sync(() => {
    if (!opts.isDraining() && state.folders.tidy.length > 0) startTidying(tidyNamedFolders);
  });

  const tidyNow = (work: Effect.Effect<void> = Effect.andThen(askAboutFolders, clearFolders)): void => {
    const clearing = work.pipe(
      Effect.andThen(tidyTheRest),
      Effect.catchDefect((defect) => Effect.logWarning("Could not clear run folders", String(defect))),
    );
    if (startClearing(clearing)) state.tidiedAt = Date.now();
  };

  /** Whether the disk has less free than the worker has to keep. It then makes room at once, and says so when that changes. */
  const isDiskFull = (): boolean => {
    const free = freeGbOf(runFolders);
    const full = state.folders.minFreeGb > 0 && free < state.folders.minFreeGb;
    if (full !== state.saidDiskIsFull) {
      state.saidDiskIsFull = full;
      const notice = full
        ? `Warning: ${Math.round(free)} GB are free on this disk, fewer than the ${state.folders.minFreeGb} it has to keep ([storage] worker_min_free_gb). This worker takes no new runs until there is room\n`
        : `There is room on this disk again (${Math.round(free)} GB free): this worker takes runs\n`;
      process.stdout.write(notice);
    }
    if (full && Date.now() - state.tidiedAt >= tidyEveryMs / 5) tidyNow();
    return full;
  };

  const initialize = Effect.gen(function* () {
    yield* askAboutFolders;
    tidyNow(clearFolders);
    return setInterval(() => tidyNow(), tidyEveryMs);
  });

  return { initialize, isDiskFull };
};
