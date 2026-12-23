/**
 * Stopping a factory and starting it again. While it is stopped none of its queued runs is given to a worker, and
 * those under way go on. A queue is never stopped for it: others may use the same one. What a person stopped only a
 * person starts again, and a supervisor starts what it stopped itself (INV-DISPATCH-095, 096).
 */
import { and, desc, eq, isNull } from "drizzle-orm";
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
  changed TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_stops_open ON factory_stops(factory_id) WHERE started_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_factory_stops_factory ON factory_stops(factory_id, stopped_at);
`;

export type FactoryStopRow = typeof factoryStops.$inferSelect;

/** Who stops a factory, or starts it: a person, or one run of its supervisor. */
export type StopActor = { readonly by: "operator" } | { readonly by: "supervisor"; readonly runId: string };

/** A stop as people and programs are told of it. */
export const stopOf = ({ stopped_by: by, reason, stopped_at: at }: FactoryStopRow): FactoryStop => ({ by, reason, at });

/** The stop that a factory is in, if it is stopped. */
export const openStop = (db: ControlPlaneSqlite, factoryId: string): FactoryStopRow | undefined =>
  db.select().from(factoryStops).where(and(eq(factoryStops.factory_id, factoryId), isNull(factoryStops.started_at))).get();

/** Every factory that is stopped, by its id. */
export const stoppedFactories = (db: ControlPlaneSqlite): ReadonlyMap<string, FactoryStopRow> =>
  new Map(db.select().from(factoryStops).where(isNull(factoryStops.started_at)).all().map((stop) => [stop.factory_id, stop]));

/** The times that a factory was stopped, the newest first. */
export const listStops = (db: ControlPlaneSqlite, factoryId: string, limit: number): ReadonlyArray<FactoryStopRow> =>
  db.select().from(factoryStops).where(eq(factoryStops.factory_id, factoryId)).orderBy(desc(factoryStops.stopped_at)).limit(limit).all();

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
    const stop: FactoryStopRow = { id: newId("stp"), factory_id: factoryId, reason, ...who, stopped_at: at, started_by: null, started_at: null, changed: null };
    db.insert(factoryStops).values(stop).run();
    return { isNew: true, stop };
  }
  if (open.stopped_by === "operator" && actor.by === "supervisor") return { isNew: false, stop: open };
  db.update(factoryStops).set({ reason, ...who }).where(eq(factoryStops.id, open.id)).run();
  return { isNew: false, stop: { ...open, reason, ...who } };
};

/** Start a factory that is stopped, or say why that is not for this one to do. Joins the caller's transaction. */
export const startFactory = (
  db: ControlPlaneSqlite,
  { factoryId, changed = null, at, by }: StopActor & { readonly factoryId: string; readonly changed?: string | null; readonly at: string },
): { readonly started: FactoryStopRow } | { readonly refused: "not_stopped" | "stopped_by_person" } => {
  const open = openStop(db, factoryId);
  if (open === undefined) return { refused: "not_stopped" };
  if (open.stopped_by === "operator" && by === "supervisor") return { refused: "stopped_by_person" };
  const started = { started_by: by, started_at: at, changed };
  db.update(factoryStops).set(started).where(eq(factoryStops.id, open.id)).run();
  return { started: { ...open, ...started } };
};
