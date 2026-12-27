/**
 * Which working folders a worker may remove. A run's folder holds what its steps were working with:
 * what the run published is kept by the control plane. So the folder of a run that is over may go, and
 * that of a run which waits for a person may go where its later steps make again what they do not find.
 */
import { and, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import { isTerminalRunStatus, TERMINAL_RUN_STATUSES } from "./run-status";
import { factoryRuns } from "./schema";

/** A run that no step works on: it is over, or waits for a person. `since` is when it last changed. */
export interface RestingRun {
  readonly id: string;
  readonly isOver: boolean;
  readonly since: string;
}

const RESTING_STATUSES = [...TERMINAL_RUN_STATUSES, "waiting-human-review"];

/** Asked about in one query, so that a disk with very many folders holds nothing else up. */
const RUNS_PER_QUERY = 500;

/**
 * Of these runs, those that are over or wait for a person and that no worker holds. A name that is no
 * run of this database, such as the folder of another control plane, is in none of the answers.
 */
export const restingRuns = (db: ControlPlaneSqlite, runIds: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<RestingRun>, ControlPlaneError> =>
  Effect.gen(function* () {
    const found: Array<RestingRun> = [];
    for (let from = 0; from < runIds.length; from += RUNS_PER_QUERY) {
      const rows = yield* attempt("all", () =>
        db
          .select({ id: factoryRuns.id, status: factoryRuns.status, since: factoryRuns.updated_at })
          .from(factoryRuns)
          .where(and(inArray(factoryRuns.id, runIds.slice(from, from + RUNS_PER_QUERY)), inArray(factoryRuns.status, RESTING_STATUSES), isNull(factoryRuns.leased_by_worker)))
          .all(),
      );
      found.push(...rows.map(({ id, status, since }) => ({ id, isOver: isTerminalRunStatus(status), since })));
      yield* Effect.yieldNow;
    }
    return found;
  });

/** From `[storage]`: how long a folder stays once its run rests. 0 leaves it where it is. */
export interface RunFolderRules {
  readonly minutesAfterEnd: number;
  readonly minutesWhileWaiting: number;
}

/**
 * Which folders may go now, and which only when the disk is nearly full, the one that rested longest
 * first. The folder of a run that waits is in neither list while `minutesWhileWaiting` is 0: nothing
 * says that its steps can do without it.
 */
export const foldersThatMayGo = (
  resting: ReadonlyArray<RestingRun>,
  { minutesAfterEnd, minutesWhileWaiting }: RunFolderRules,
  now: Date,
): { readonly due: ReadonlyArray<string>; readonly toMakeRoom: ReadonlyArray<string> } => {
  const due: Array<string> = [];
  const toMakeRoom: Array<string> = [];
  for (const { id, isOver, since } of [...resting].sort((a, b) => a.since.localeCompare(b.since) || a.id.localeCompare(b.id))) {
    const minutes = isOver ? minutesAfterEnd : minutesWhileWaiting;
    if (!isOver && minutes === 0) continue;
    const isDue = minutes > 0 && now.getTime() - Date.parse(since) >= minutes * 60_000;
    (isDue ? due : toMakeRoom).push(id);
  }
  return { due, toMakeRoom };
};
