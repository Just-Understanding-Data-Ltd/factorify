/**
 * Clearing the working folders of runs from this worker's disk, as the control plane advises: it knows which
 * runs are over or wait for a person, and whether what they published is kept. The worker knows what is on
 * its disk and how much of it is free.
 */
import { existsSync, readdirSync, renameSync, statfsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TidyFolder } from "@factorify/config";
import { Effect } from "effect";
import { SCRATCH_MAX_AGE_MS, sweepStaleScratch } from "./scratch-sweep";

/** What the control plane says of this worker's folders and of the free disk it has to keep. */
export interface RunFolderAdvice {
  readonly remove: ReadonlyArray<string>;
  readonly toMakeRoom: ReadonlyArray<string>;
  readonly idleDays: number;
  readonly lowFreeGb: number;
  readonly minFreeGb: number;
  /** The other folders of this machine to tidy, as config.toml names them. */
  readonly tidy: ReadonlyArray<TidyFolder>;
}

/** What holds before the control plane has answered, and with one that is too old to: only a folder that nothing touched for a week goes. */
export const UNADVISED: RunFolderAdvice = { remove: [], toMakeRoom: [], idleDays: 7, lowFreeGb: 0, minFreeGb: 0, tidy: [] };

/** The name of a folder while it is being removed. */
const GOING = ".going-";

/** How much is free on the disk that a folder is on, or will be on once it is made. Without an answer there is no limit to keep. */
export const freeGbOf = (folder: string): number => {
  let there = folder;
  while (!existsSync(there) && dirname(there) !== there) there = dirname(there);
  try {
    const { bavail, bsize } = statfsSync(there);
    return (bavail * bsize) / 1024 ** 3;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

const foldersIn = (root: string): ReadonlyArray<string> => {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name);
  } catch {
    return [];
  }
};

/** The folders of runs under a root, by the ids of their runs. */
export const runFoldersIn = (root: string): ReadonlyArray<string> => foldersIn(root).filter((name) => !name.startsWith(GOING));

let removals = 0;

/**
 * Give a folder another name, so that a step which begins at this moment makes a folder of its own and never
 * finds half of the old one. Answers where it is now, or nothing when it was not there to take: another
 * worker of this machine was told the same, and may have been quicker.
 */
const setAside = (root: string, name: string): string | undefined => {
  const going = join(root, `${GOING}${process.pid}-${++removals}-${name}`);
  try {
    renameSync(join(root, name), going);
    return going;
  } catch {
    return undefined;
  }
};

/** Delete a folder that was set aside, without holding up the worker's other work. What is left of it goes with the next pass. */
const deleteAside = (going: string): Effect.Effect<void> =>
  Effect.tryPromise({ try: () => rm(going, { recursive: true, force: true }), catch: String }).pipe(Effect.catch((why) => Effect.logWarning(`Could not remove ${going}: ${why}`)));

interface Clearing {
  /** Where the runs of this worker's control plane have their folders. */
  readonly root: string;
  readonly advice: RunFolderAdvice;
  /** Whether this worker is carrying out the run now. */
  readonly inUse: (runId: string) => boolean;
  /** What is free on the disk at the moment it is asked. */
  readonly freeGb: () => number;
}

/**
 * Remove the folders the control plane named: those whose time has come, and then the others one by one for
 * as long as the disk has less free than the lower limit. Only a folder that is there, that no run of this
 * worker uses and whose name is that of a run is touched, whatever the control plane says. Answers what went.
 */
export const clearRunFolders = ({ root, advice, inUse, freeGb }: Clearing): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    // What a pass that was cut short has left.
    for (const left of foldersIn(root).filter((name) => name.startsWith(GOING))) {
      yield* Effect.ignore(Effect.tryPromise(() => rm(join(root, left), { recursive: true, force: true })));
    }
    const there = new Set(runFoldersIn(root));
    const removed: Array<string> = [];
    const take = (name: string) => (there.delete(name) && !inUse(name) ? setAside(root, name) : undefined);
    // All of them get another name before the first is deleted, which can take minutes: what the control plane
    // said of them is a moment old then, and a run that is taken up again later starts in a folder of its own.
    const aside = advice.remove.flatMap((name) => {
      const going = take(name);
      return going === undefined ? [] : [{ name, going }];
    });
    for (const { name, going } of aside) {
      yield* deleteAside(going);
      removed.push(name);
    }
    for (const name of advice.toMakeRoom) {
      if (freeGb() >= advice.lowFreeGb) break;
      const going = take(name);
      if (going === undefined) continue;
      yield* deleteAside(going);
      removed.push(name);
    }
    return removed;
  });

const DAY_MS = 24 * 3600 * 1000;

/**
 * Remove the folders that nothing has touched for too long, whatever became of their runs. `idleDays` is the
 * setting of this worker's control plane, so it holds for the folders of its own runs. Beside them lie those
 * of other control planes on this machine, which did not set it: they keep the week they always had.
 */
export const sweepIdleFolders = ({ own, shared, idleDays, now }: { readonly own: string; readonly shared: string; readonly idleDays: number; readonly now: number }): ReadonlyArray<string> => [
  ...sweepStaleScratch([own], idleDays * DAY_MS, now),
  ...sweepStaleScratch([shared], Math.max(idleDays * DAY_MS, SCRATCH_MAX_AGE_MS), now),
];
