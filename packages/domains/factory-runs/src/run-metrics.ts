/**
 * Run metrics on the control-plane SQLite database: outcome metrics (views, conversion, a score)
 * observed for a run, credited to the run's factory and arm.
 */
import { asc, eq } from "drizzle-orm";
import { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, newId } from "@factorify/runtime";
import type { RunMetricInput } from "./run-requests";
import { runMetrics } from "./schema";

export type RunMetric = typeof runMetrics.$inferSelect;

/** Record a metric against a run, observed now unless the input says when. Joins the caller's transaction. */
export const insertRunMetric = (
  db: ControlPlaneSqlite,
  metric: { readonly runId: string; readonly factoryId: string; readonly armId: string; readonly input: RunMetricInput },
): string => {
  const { runId, factoryId, armId, input } = metric;
  const id = newId("met");
  db.insert(runMetrics)
    .values({
      id,
      run_id: runId,
      factory_id: factoryId,
      arm_id: armId,
      metric_key: input.metricKey,
      value: input.value,
      unit: input.unit,
      source: input.source,
      observed_at: input.observedAt ?? new Date().toISOString(),
      lag_hours: input.lagHours ?? null,
      tags_json: input.tagsJson ?? "{}",
    })
    .run();
  return id;
};

/** The run metrics service on the control-plane database. */
export const makeRunMetrics = (db: ControlPlaneSqlite) => ({
  /** A run's metrics, oldest observation first. */
  listForRun: (runId: string): Effect.Effect<ReadonlyArray<RunMetric>, ControlPlaneError> =>
    attempt("all", () =>
      db.select().from(runMetrics).where(eq(runMetrics.run_id, runId)).orderBy(asc(runMetrics.observed_at)).all(),
    ),
});

export type RunMetrics = ReturnType<typeof makeRunMetrics>;
