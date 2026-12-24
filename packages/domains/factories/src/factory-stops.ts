/**
 * Stopping a factory and starting it again. While it is stopped none of its queued runs is given to a worker, and
 * those under way go on. A queue is never stopped for it: others may use the same one. What a person stopped only a
 * person starts again. A supervisor starts what it stopped itself, and when it changed the code meanwhile, only once
 * a run that was made again shows that the change holds (INV-DISPATCH-095 to 098).
 */
import { isTerminalRunStatus, lastSentBackBy, runStatus } from "@domains/factory-runs";
import { factoryEvents } from "@domains/factory-runs/schema";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { type ControlPlaneSqlite, newId } from "@factorify/runtime";
import type { FactoryStop } from "./factory-schema";
import { factoryStops } from "./schema";

/** The table of `factoryStops`, for the database to be made with. */
export const FACTORY_STOPS_DDL = `
CREATE TABLE IF NOT EXISTS factory_stops (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  stopped_by TEXT NOT NULL,
  stopped_by_run TEXT,
  stopped_at TEXT NOT NULL,
  started_by TEXT,
  started_at TEXT,
  changed TEXT,
  trial_run_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_stops_open ON factory_stops(factory_id) WHERE started_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_factory_stops_factory ON factory_stops(factory_id, stopped_at);
`;

export type FactoryStopRow = typeof factoryStops.$inferSelect;

/** Who stops a factory, or starts it: a person, or one run of its supervisor. */
export type StopActor = { readonly by: "operator" } | { readonly by: "supervisor"; readonly runId: string };

/** A stop as people and programs are told of it. */
export const stopOf = ({ stopped_by: by, reason, stopped_at: at, changed, trial_run_id: trialRunId }: FactoryStopRow): FactoryStop => ({ by, reason, at, changed, trialRunId });

/** The stop that a factory is in, if it is stopped. */
export const openStop = (db: ControlPlaneSqlite, factoryId: string): FactoryStopRow | undefined =>
  db.select().from(factoryStops).where(and(eq(factoryStops.factory_id, factoryId), isNull(factoryStops.started_at))).get();

/** Every factory that is stopped, by its id. */
export const stoppedFactories = (db: ControlPlaneSqlite): ReadonlyMap<string, FactoryStopRow> =>
  new Map(db.select().from(factoryStops).where(isNull(factoryStops.started_at)).all().map((stop) => [stop.factory_id, stop]));

/** The times that a factory was stopped, the newest first. */
export const listStops = (db: ControlPlaneSqlite, factoryId: string, limit: number): ReadonlyArray<FactoryStopRow> =>
  db.select().from(factoryStops).where(eq(factoryStops.factory_id, factoryId)).orderBy(desc(factoryStops.stopped_at)).limit(limit).all();

/** The run that starts all the same, with those that it starts itself: the one that is made again. None while the stop is a person's. */
export const letThrough = ({ stopped_by, trial_run_id }: FactoryStopRow): string | null => (stopped_by === "supervisor" ? trial_run_id : null);

/** Whether the stop of its factory keeps a run from starting. */
export const isHeldBy = (stop: FactoryStopRow, run: { readonly id: string; readonly root_run_id: string | null }): boolean => {
  const free = letThrough(stop);
  return free === null || (run.id !== free && run.root_run_id !== free);
};

/** As much of a commit's hash as names it to a person. */
const SHORT_SHA = 12;

/** What a supervisor says that it changed, with where that is. */
export const changeInWords = ({ changed, commit }: { readonly changed: string; readonly commit?: string | null | undefined }): string =>
  commit === undefined || commit === null ? changed : `${changed.replace(/\.$/, "")} (commit ${commit.slice(0, SHORT_SHA)})`;

/** What a launch had changed already when it stops the factory, and the run that it sent back since. That change is to be shown to hold as well. */
const changedBefore = (db: ControlPlaneSqlite, factoryId: string, launchId: string): Pick<FactoryStopRow, "changed" | "trial_run_id"> => {
  const said = (field: "changed" | "commit") => sql`json_extract(${factoryEvents.payload_json}, ${`$.${field}`})`;
  const changes = db
    .select({ at: factoryEvents.occurred_at, changed: said("changed").mapWith(String), commit: said("commit").mapWith(String) })
    .from(factoryEvents)
    .where(and(eq(factoryEvents.run_id, launchId), eq(factoryEvents.event_type, "supervisor_change_loaded")))
    .orderBy(asc(factoryEvents.occurred_at), asc(sql`rowid`))
    .all();
  const last = changes.at(-1);
  if (last === undefined) return { changed: null, trial_run_id: null };
  return { changed: changes.map(changeInWords).join("\n"), trial_run_id: lastSentBackBy(db, factoryId, "supervisor", last.at) ?? null };
};

/**
 * Stop a factory. One that is stopped already stays in the stop it is in, and a person's word goes over the
 * supervisor's: the stop is theirs from then on. Joins the caller's transaction.
 */
export const stopFactory = (
  db: ControlPlaneSqlite,
  { factoryId, reason, at, ...actor }: StopActor & { readonly factoryId: string; readonly reason: string; readonly at: string },
): { readonly isNew: boolean; readonly stop: FactoryStopRow } => {
  const who = { stopped_by: actor.by, stopped_by_run: actor.by === "supervisor" ? actor.runId : null };
  const open = openStop(db, factoryId);
  if (open === undefined) {
    const before = actor.by === "supervisor" ? changedBefore(db, factoryId, actor.runId) : { changed: null, trial_run_id: null };
    const stop: FactoryStopRow = { id: newId("stp"), factory_id: factoryId, reason, ...who, stopped_at: at, started_by: null, started_at: null, ...before };
    db.insert(factoryStops).values(stop).run();
    return { isNew: true, stop };
  }
  if (open.stopped_by === "operator" && actor.by === "supervisor") return { isNew: false, stop: open };
  db.update(factoryStops).set({ reason, ...who }).where(eq(factoryStops.id, open.id)).run();
  return { isNew: false, stop: { ...open, reason, ...who } };
};

/**
 * Keep with the stop of a factory what was changed in its code, in words for a person. What showed that an earlier
 * change holds says nothing of this one. False when the factory is not stopped. Joins the caller's transaction.
 */
export const noteChange = (db: ControlPlaneSqlite, factoryId: string, changed: string): boolean => {
  const open = openStop(db, factoryId);
  if (open === undefined) return false;
  const all = open.changed === null ? changed : `${open.changed}\n${changed}`;
  db.update(factoryStops).set({ changed: all, trial_run_id: null }).where(eq(factoryStops.id, open.id)).run();
  return true;
};

/** Name the run that is made again while its supervisor keeps the factory stopped. Joins the caller's transaction. */
export const tryAgainWith = (db: ControlPlaneSqlite, factoryId: string, runId: string): void => {
  db.update(factoryStops)
    .set({ trial_run_id: runId })
    .where(and(eq(factoryStops.factory_id, factoryId), isNull(factoryStops.started_at), eq(factoryStops.stopped_by, "supervisor")))
    .run();
};

/** The run that is to show whether a change holds, and how it stands. */
export interface Trial {
  readonly runId: string;
  readonly status: string;
}

/** Why a factory stays stopped, with the run that is to show whether the change holds where it is about that. */
export type StartRefusal =
  | { readonly refused: "not_stopped" | "stopped_by_person" | "not_tried" }
  | { readonly refused: "still_tried" | "did_not_hold"; readonly trial: Trial };

/** The run that is made again since the code was last changed, if there is one. */
export const trialOf = (db: ControlPlaneSqlite, { trial_run_id: runId }: FactoryStopRow): Trial | undefined => {
  const status = runId === null ? null : runStatus(db, runId);
  return runId === null || status === null ? undefined : { runId, status };
};

/** What is still to be shown before a supervisor may start a factory whose code was changed. */
const unproven = (db: ControlPlaneSqlite, stop: FactoryStopRow): StartRefusal | undefined => {
  if (stop.changed === null) return undefined;
  const trial = trialOf(db, stop);
  if (trial === undefined) return { refused: "not_tried" };
  if (trial.status === "passed" || trial.status === "waiting-human-review") return undefined;
  return { refused: isTerminalRunStatus(trial.status) ? "did_not_hold" : "still_tried", trial };
};

/** Start a factory that is stopped, or say why that is not for this one to do. Joins the caller's transaction. */
export const startFactory = (
  db: ControlPlaneSqlite,
  { factoryId, at, by }: StopActor & { readonly factoryId: string; readonly at: string },
): { readonly started: FactoryStopRow } | StartRefusal => {
  const open = openStop(db, factoryId);
  if (open === undefined) return { refused: "not_stopped" };
  if (by === "supervisor") {
    if (open.stopped_by === "operator") return { refused: "stopped_by_person" };
    const refusal = unproven(db, open);
    if (refusal) return refusal;
  }
  const started = { started_by: by, started_at: at };
  db.update(factoryStops).set(started).where(eq(factoryStops.id, open.id)).run();
  return { started: { ...open, ...started } };
};
