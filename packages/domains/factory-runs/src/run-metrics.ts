/**
 * Run metrics on the control-plane SQLite database: outcome metrics (views, conversion, a score)
 * observed for a run, credited to the run's factory and arm.
 */
import { randomUUID } from "node:crypto";
import { asc, desc, eq } from "drizzle-orm";
import { Data, Effect } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { runMetrics } from "./schema.control-plane";

export type RunMetric = typeof runMetrics.$inferSelect;

export interface RunMetricInput {
  readonly metricKey: string;
  readonly value: number;
  readonly unit: string;
  readonly source: string;
  readonly observedAt?: string | undefined;
  readonly lagHours?: number | undefined;
  readonly tagsJson?: string | undefined;
}

export class RunMetricError extends Data.TaggedError("RunMetricError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

/** The most recent metrics of a factory that one listing returns. */
const FACTORY_METRIC_LIMIT = 500;

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, RunMetricError> =>
  Effect.try({
    try: body,
    catch: (err) => new RunMetricError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/** The run metrics service on the control-plane database. */
export const makeRunMetrics = (db: ControlPlaneSqlite) => ({
  /** Record a metric against a run, observed now unless the input says when. */
  record: (params: {
    readonly runId: string;
    readonly factoryId: string;
    readonly armId: string;
    readonly input: RunMetricInput;
  }): Effect.Effect<{ readonly id: string }, RunMetricError> =>
    attempt("run", () => {
      const id = `met_${randomUUID().slice(0, 12)}`;
      db.insert(runMetrics)
        .values({
          id,
          run_id: params.runId,
          factory_id: params.factoryId,
          arm_id: params.armId,
          metric_key: params.input.metricKey,
          value: params.input.value,
          unit: params.input.unit,
          source: params.input.source,
          observed_at: params.input.observedAt ?? new Date().toISOString(),
          lag_hours: params.input.lagHours ?? null,
          tags_json: params.input.tagsJson ?? "{}",
        })
        .run();
      return { id };
    }),

  /** A run's metrics, oldest observation first. */
  listForRun: (runId: string): Effect.Effect<ReadonlyArray<RunMetric>, RunMetricError> =>
    attempt("all", () =>
      db.select().from(runMetrics).where(eq(runMetrics.run_id, runId)).orderBy(asc(runMetrics.observed_at)).all(),
    ),

  /** A factory's 500 most recent metrics, newest observation first. */
  listForFactory: (factoryId: string): Effect.Effect<ReadonlyArray<RunMetric>, RunMetricError> =>
    attempt("all", () =>
      db
        .select()
        .from(runMetrics)
        .where(eq(runMetrics.factory_id, factoryId))
        .orderBy(desc(runMetrics.observed_at))
        .limit(FACTORY_METRIC_LIMIT)
        .all(),
    ),
});

export type RunMetrics = ReturnType<typeof makeRunMetrics>;
