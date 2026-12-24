/** What became of a factory's runs within a time and how the others stand, for whoever looks after the factory. It only reads. */
import { and, count, desc, eq, gt, gte, inArray, lte, max, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/sqlite-core";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { findEntry } from "./run-entries";
import { CLOSING_EVENTS, TERMINAL_RUN_STATUSES } from "./run-status";
import { approvalGates, factoryEvents, factoryRuns } from "./schema";

/** From after `since` until `until`, so that spans that follow each other have nothing twice. */
export interface Span {
  readonly since: string;
  readonly until: string;
}

/** A run whose work is there to be looked at. */
interface MadeRun {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly score: number | null;
  readonly error: string | null;
  /** When it ended, or came to the review that it waits at. */
  readonly at: string;
}

/** The runs of a factory that ended within a span or came to a person in it, and are still there: the newest first. */
export const madeWithin = (db: ControlPlaneSqlite, factoryId: string, { since, until }: Span): ReadonlyArray<MadeRun> => {
  const ended = db
    .select({ runId: factoryEvents.run_id, at: factoryEvents.occurred_at })
    .from(factoryEvents)
    .innerJoin(factoryRuns, eq(factoryRuns.id, factoryEvents.run_id))
    .where(
      and(
        eq(factoryEvents.factory_id, factoryId),
        gt(factoryEvents.occurred_at, since),
        lte(factoryEvents.occurred_at, until),
        inArray(factoryEvents.event_type, Object.values(CLOSING_EVENTS).flat()),
        // One that was sent back since is being made again.
        inArray(factoryRuns.status, [...TERMINAL_RUN_STATUSES]),
      ),
    );
  const held = db
    .select({ runId: approvalGates.run_id, at: approvalGates.created_at })
    .from(approvalGates)
    .where(and(eq(approvalGates.status, "pending"), eq(approvalGates.factory_id, factoryId), gt(approvalGates.created_at, since), lte(approvalGates.created_at, until)));
  const made = unionAll(ended, held).as("made");
  const at = max(made.at);
  return db
    .select({ id: factoryRuns.id, title: factoryRuns.title, status: factoryRuns.status, score: factoryRuns.rubric_score, error: factoryRuns.last_error, at })
    .from(made)
    .innerJoin(factoryRuns, eq(factoryRuns.id, made.runId))
    .groupBy(factoryRuns.id)
    .orderBy(desc(at), desc(factoryRuns.id))
    .all()
    .map((run) => ({ ...run, at: run.at ?? until }));
};

/** The runs of a factory that were begun and are not done, each with the step it is at and since when: the oldest first. */
export const runsUnderWay = (db: ControlPlaneSqlite, factoryId: string, limit: number) =>
  db
    .select({ id: factoryRuns.id, title: factoryRuns.title, step: factoryRuns.current_stage, updatedAt: factoryRuns.updated_at })
    .from(factoryRuns)
    .where(and(eq(factoryRuns.factory_id, factoryId), inArray(factoryRuns.status, ["running", "sleeping", "paused"])))
    .orderBy(factoryRuns.created_at, factoryRuns.id)
    .limit(limit)
    .all()
    .map(({ updatedAt, ...run }) => ({ ...run, since: findEntry(db, run.id, run.step)?.started_at ?? updatedAt }));

/** How many runs of a factory have each status. */
export const runsByStatus = (db: ControlPlaneSqlite, factoryId: string): ReadonlyMap<string, number> =>
  new Map(
    db
      .select({ status: factoryRuns.status, runs: count() })
      .from(factoryRuns)
      .where(eq(factoryRuns.factory_id, factoryId))
      .groupBy(factoryRuns.status)
      .all()
      .map(({ status, runs }) => [status, runs]),
  );

/** The run of a factory that this one sent back last, since this time where one is given. */
export const lastSentBackBy = (db: ControlPlaneSqlite, factoryId: string, actor: string, since = ""): string | undefined =>
  db
    .select({ runId: factoryEvents.run_id })
    .from(factoryEvents)
    // The plus keeps SQLite from the index on factories, by which it would go through everything that happened in this one.
    .where(and(eq(sql`+${factoryEvents.factory_id}`, factoryId), eq(factoryEvents.event_type, "run_reset"), eq(factoryEvents.actor, actor), gte(factoryEvents.occurred_at, since)))
    .orderBy(desc(factoryEvents.occurred_at), desc(sql`rowid`))
    .limit(1)
    .get()?.runId ?? undefined;
