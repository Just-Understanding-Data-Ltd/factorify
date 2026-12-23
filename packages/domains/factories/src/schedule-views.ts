/**
 * What a person is told of a schedule beside what it is set to: its next times, how the runs of the last time
 * went, which of its runs is still open, and what stands in its way. Many schedules take as many queries as
 * one, and one more for each factory.
 */
import { and, asc, eq, inArray, like, or, sql } from "drizzle-orm";
import { Array as Arr } from "effect";
import { factoryRefusal, OPEN_RUN_STATUSES } from "@domains/factory-runs";
import { factoryRuns } from "@domains/factory-runs/schema";
import { type ControlPlaneSqlite, parseJsonObject } from "@factorify/runtime";
import { computeNextFire, computeUpcomingFireIsos } from "./schedule";
import type { ScheduledRun, ScheduleObstacle, WorkflowScheduleView } from "./schedule-schema";
import { workflowSchedules } from "./schema";
import { scheduleMisfit } from "./trigger-fit";

export type WorkflowSchedule = typeof workflowSchedules.$inferSelect;

/** What `last_error` holds after a time that came round while an earlier run was open, or while nothing looked at it. */
export const LEFT_OUT = "Its last run had not ended";
export const MISSED = "Factorify was not running";

const scheduleIdOfRun = sql`json_extract(${factoryRuns.manifest_json}, '$.scheduleId')`.mapWith(workflowSchedules.id);
const startedBySchedule = like(factoryRuns.id, "run_sched_%");
const runColumns = {
  id: factoryRuns.id,
  status: factoryRuns.status,
  created_at: factoryRuns.created_at,
  updated_at: factoryRuns.updated_at,
};
/** The order in which runs were made: those of one batch have the same time. */
const inOrder = asc(sql`${factoryRuns}.rowid`);

const runOf = ({ id, status, created_at, updated_at }: ScheduledRun): ScheduledRun => ({ id, status, created_at, updated_at });

/** Why a factory can run nothing, and what it says of the values that a schedule has. */
const factoryChecks = (db: ControlPlaneSqlite, id: string) => ({ refusal: factoryRefusal(db, id), misfit: scheduleMisfit(db, id) });

const obstacleOf = (row: WorkflowSchedule, { refusal, misfit }: ReturnType<typeof factoryChecks>, hasOpenRun: boolean, now: Date): ScheduleObstacle | null => {
  const next = computeNextFire(row.cron_expr, row.timezone, now);
  if (!next.ok) return { kind: "timing", message: next.message };
  if (refusal !== undefined) return { kind: "factory", message: refusal };
  const unread = misfit(parseJsonObject(row.payload_json));
  if (unread !== undefined) return { kind: "values", message: unread };
  if (row.status === "paused") return null;
  if (row.buffered_pending === 1) return { kind: "waiting", message: "It was due while its last run was going, and starts as soon as that has ended" };
  if (row.last_error === LEFT_OUT && row.overlap_policy === "skip" && hasOpenRun) {
    return { kind: "skipping", message: "Its last run has not ended, and each time that comes round is left out until it has" };
  }
  return row.last_error === MISSED
    ? { kind: "missed", message: "Factorify was not running when it was last due, so nothing was started" }
    : null;
};

/** Reads what these schedules have to say, and gives what turns each of them into what a person sees. */
export const scheduleViewer = (db: ControlPlaneSqlite, rows: ReadonlyArray<WorkflowSchedule>, now: Date = new Date()) => {
  const ids = rows.map(({ id }) => id);
  const open = Arr.groupBy(
    db
      .select({ scheduleId: scheduleIdOfRun, ...runColumns })
      .from(factoryRuns)
      .where(and(startedBySchedule, inArray(factoryRuns.status, [...OPEN_RUN_STATUSES]), inArray(scheduleIdOfRun, ids)))
      .orderBy(inOrder)
      .all(),
    ({ scheduleId }) => scheduleId,
  );
  // The runs of one firing are made at the moment that the schedule keeps as its last.
  const last = Arr.groupBy(
    db
      .select({ scheduleId: workflowSchedules.id, ...runColumns })
      .from(workflowSchedules)
      .innerJoin(
        factoryRuns,
        or(
          eq(factoryRuns.id, workflowSchedules.last_run_id),
          and(eq(factoryRuns.created_at, workflowSchedules.last_run_at), startedBySchedule, eq(scheduleIdOfRun, workflowSchedules.id)),
        ),
      )
      .where(inArray(workflowSchedules.id, ids))
      .orderBy(inOrder)
      .all(),
    ({ scheduleId }) => scheduleId,
  );
  const factories = new Map([...new Set(rows.map((row) => row.factory_id))].map((id) => [id, factoryChecks(db, id)] as const));
  return (row: WorkflowSchedule): WorkflowScheduleView => {
    const openRuns = open[row.id] ?? [];
    const [oldest] = openRuns;
    return {
      ...row,
      upcomingRuns: row.status === "active" ? computeUpcomingFireIsos(row.cron_expr, row.timezone, 3, now) : [],
      lastRuns: (last[row.id] ?? []).map(runOf),
      openRuns: { count: openRuns.length, oldest: oldest ? runOf(oldest) : null },
      obstacle: obstacleOf(row, factories.get(row.factory_id) ?? factoryChecks(db, row.factory_id), oldest !== undefined, now),
    };
  };
};
