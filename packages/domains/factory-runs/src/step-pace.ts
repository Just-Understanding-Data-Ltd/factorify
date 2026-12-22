/**
 * How long an attempt's steps took beside how long the same steps usually take. Attempts cannot be compared
 * whole: one that carries on after a review may have a single short step left.
 */
import { sql } from "drizzle-orm";
import { Schema } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { isNote } from "@factorify/sdk/protocol";
import { liveEntries } from "./run-entries";

/** With fewer earlier times than this, nobody can say what is usual. */
const MIN_SAMPLES = 5;
const MAX_SAMPLES = 20;
/** How far back runs of the same arm are looked for, and how many of an attempt's steps are compared. */
const MAX_RUNS_READ = 200;
const MAX_STEPS = 50;

const Durations = Schema.Array(Schema.Struct({ name: Schema.String, duration_ms: Schema.Number }));

const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (index: number) => sorted[index] ?? 0;
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? at(half) : (at(half - 1) + at(half)) / 2;
};

/**
 * What each of these steps usually takes: the median of the last runs of the same factory and arm that passed,
 * since another arm may well ask a slower model. A step without enough history is left out.
 */
export const usualStepMs = (
  db: ControlPlaneSqlite,
  run: { readonly runId: string; readonly factoryId: string; readonly armId: string },
  names: ReadonlyArray<string>,
): ReadonlyMap<string, number> => {
  if (names.length === 0) return new Map();
  // CROSS JOIN keeps SQLite to this order: the runs by their index, then each journal row by its unique key.
  const earlier = Schema.decodeUnknownSync(Durations)(
    db.all(sql`SELECT steps.value AS name, j.duration_ms
      FROM (SELECT id FROM (
          SELECT id, arm_id, created_at FROM factory_runs
          WHERE factory_id = ${run.factoryId} AND status = 'passed'
          ORDER BY created_at DESC, id DESC LIMIT ${MAX_RUNS_READ})
        WHERE arm_id = ${run.armId} AND id <> ${run.runId} ORDER BY created_at DESC, id DESC LIMIT ${MAX_SAMPLES}) runs
      CROSS JOIN json_each(${JSON.stringify(names)}) steps
      CROSS JOIN workflow_journal j ON j.idempotency_key = 'step:' || runs.id || ':' || steps.value
      WHERE j.status = 'completed' AND j.duration_ms IS NOT NULL`),
  );
  return new Map(
    names.flatMap((name) => {
      const samples = earlier.filter((step) => step.name === name).map(({ duration_ms }) => duration_ms);
      return samples.length < MIN_SAMPLES ? [] : [[name, median(samples)] as const];
    }),
  );
};

export interface StepPace {
  readonly tookMs: number;
  readonly usualMs: number;
}

/**
 * The time an attempt's finished steps took together, and the time they usually take. Steps without enough
 * history are left out of both.
 */
export const stepPace = (
  db: ControlPlaneSqlite,
  attempt: { readonly runId: string; readonly attempt: number; readonly factoryId: string; readonly armId: string },
): StepPace => {
  const steps = liveEntries(db, attempt.runId)
    .flatMap(({ activity_name: name, attempt: finishedBy, status, duration_ms: tookMs }) =>
      // A note's time is part of its step's.
      finishedBy === attempt.attempt && status === "completed" && tookMs !== null && !isNote(name) ? [{ name, tookMs }] : [],
    )
    .slice(-MAX_STEPS);
  const usual = usualStepMs(db, attempt, steps.map(({ name }) => name));
  return steps.reduce(
    (pace, { name, tookMs }): StepPace => {
      const usualMs = usual.get(name);
      return usualMs === undefined ? pace : { tookMs: pace.tookMs + tookMs, usualMs: pace.usualMs + usualMs };
    },
    { tookMs: 0, usualMs: 0 },
  );
};
