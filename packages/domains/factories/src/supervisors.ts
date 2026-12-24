/** How the supervisor of each factory stands. A row is never deleted, so what a person chose outlives a mistake in a vertical. */
import { eq, isNotNull } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { supervisors } from "./schema";

/** The table of `supervisors`, for the database to be made with. */
export const SUPERVISORS_DDL = `
CREATE TABLE IF NOT EXISTS supervisors (
  factory_id TEXT PRIMARY KEY,
  is_on INTEGER NOT NULL DEFAULT 1,
  first_seen_at TEXT NOT NULL,
  next_look_at TEXT NOT NULL,
  launch_id TEXT,
  not_started TEXT,
  updated_at TEXT NOT NULL
);
`;

export type SupervisorRow = typeof supervisors.$inferSelect;

export const findSupervisor = (db: ControlPlaneSqlite, factoryId: string): SupervisorRow | undefined =>
  db.select().from(supervisors).where(eq(supervisors.factory_id, factoryId)).get();

/** The factories with a launch that is under way, or whose end has yet to be dealt with. */
export const factoriesWithLaunch = (db: ControlPlaneSqlite): ReadonlyArray<string> =>
  db.select({ id: supervisors.factory_id }).from(supervisors).where(isNotNull(supervisors.launch_id)).all().map(({ id }) => id);

/** Joins the caller's transaction. */
export const saveSupervisor = (db: ControlPlaneSqlite, supervisor: SupervisorRow): void => {
  db.insert(supervisors).values(supervisor).onConflictDoUpdate({ target: supervisors.factory_id, set: supervisor }).run();
};
