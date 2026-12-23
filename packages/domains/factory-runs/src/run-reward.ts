/** What runs earn their arms, by the reward formula of their factory if it has one. Everything here joins the caller's transaction. */
import { and, asc, eq, inArray, max, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { type RewardFormula, RewardFormulaSchema, SCORE_METRIC } from "@factorify/sdk/factory-settings";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { evaluateStrictReward, type Measurement, rewardOf, type StrictReward } from "./metrics";
import { factoryEvents, runMetrics } from "./schema";

const FormulaRows = Schema.Array(Schema.Struct({ reward_json: Schema.NullOr(Schema.String) }));
const decodeFormula = Schema.decodeUnknownOption(Schema.fromJsonString(RewardFormulaSchema));

/** The factory's formula as it is now. One that cannot be read counts as none, as when it was registered. */
const formulaOf = (db: ControlPlaneSqlite, factoryId: string): RewardFormula | undefined => {
  const [row] = Schema.decodeUnknownSync(FormulaRows)(db.all(sql`SELECT reward_json FROM factories WHERE id = ${factoryId}`));
  return Option.getOrUndefined(decodeFormula(row?.reward_json));
};

interface PassedRun {
  readonly runId: string;
  readonly score: number | null;
  readonly endedAt: string;
}

/** From the event log, which outlives the journal of a closed run. */
const lastReplaced = (db: ControlPlaneSqlite, runId: string): string | null =>
  db
    .select({ at: max(factoryEvents.occurred_at) })
    .from(factoryEvents)
    .where(and(eq(factoryEvents.run_id, runId), sql`json_extract(${factoryEvents.payload_json}, '$.replacedWork') = 1`))
    .get()?.at ?? null;

const rewardBy = (db: ControlPlaneSqlite, formula: RewardFormula | undefined, { runId, ...run }: PassedRun): number => {
  const counted = formula?.metrics.map(({ metric }) => metric) ?? [];
  if (counted.length === 0) return rewardOf(formula, { ...run, metrics: [], replacedAt: null });
  const metrics = db
    .select()
    .from(runMetrics)
    .where(and(eq(runMetrics.run_id, runId), inArray(runMetrics.metric_key, counted)))
    .orderBy(asc(sql`rowid`))
    .all();
  return rewardOf(formula, { ...run, metrics, replacedAt: lastReplaced(db, runId) });
};

/** What a run earns its arm as it passes, from its score and the metrics that are in already. */
export const rewardForPassing = (db: ControlPlaneSqlite, run: PassedRun & { readonly factoryId: string }): number =>
  rewardBy(db, formulaOf(db, run.factoryId), run);

const EarnedRows = Schema.Array(Schema.Struct({ rubric_score: Schema.NullOr(Schema.Number), arm_reward: Schema.Number, ended_at: Schema.String }));

/**
 * Calculate a run's reward again, now that this metric of it was recorded, and give by how much its arm's
 * reward changes. Only for a run that passed, and only when its reward goes by that metric.
 */
export const settleRunReward = (
  db: ControlPlaneSqlite,
  recorded: { readonly runId: string; readonly factoryId: string; readonly metricKey: string },
): number => {
  const { runId, factoryId, metricKey } = recorded;
  const formula = formulaOf(db, factoryId);
  if (metricKey !== SCORE_METRIC && !formula?.metrics.some(({ metric }) => metric === metricKey)) return 0;
  const [run] = Schema.decodeUnknownSync(EarnedRows)(
    db.all(sql`SELECT rubric_score, arm_reward, COALESCE(published_at, updated_at) AS ended_at FROM factory_runs
      WHERE id = ${runId} AND status = 'passed' AND arm_reward IS NOT NULL`),
  );
  if (!run) return 0;
  const reward = rewardBy(db, formula, { runId, score: run.rubric_score, endedAt: run.ended_at });
  db.run(sql`UPDATE factory_runs SET arm_reward = ${reward} WHERE id = ${runId}`);
  return reward - run.arm_reward;
};

/** Metric keys that affect a reward formula (its metrics, plus `score` when scoreWeight > 0). */
export const rewardMetricKeys = (formula: RewardFormula): ReadonlyArray<string> => [
  ...new Set([...formula.metrics.map(({ metric }) => metric), ...(formula.scoreWeight > 0 ? [SCORE_METRIC] : [])]),
];

/**
 * Evaluate strict rewards for a batch of passed runs using Drizzle queries in two round trips.
 * Runs missing any required metric or score are omitted from the returned map.
 */
export const strictRewardsForRuns = (
  db: ControlPlaneSqlite,
  formula: RewardFormula,
  runs: ReadonlyArray<PassedRun>,
): ReadonlyMap<string, StrictReward> => {
  const results = new Map<string, StrictReward>();
  if (runs.length === 0) return results;
  const runIds = runs.map(({ runId }) => runId);
  const counted = [...new Set(formula.metrics.map(({ metric }) => metric))];

  const metricsByRun = new Map<string, Array<Measurement>>();
  if (counted.length > 0) {
    const rows = db
      .select()
      .from(runMetrics)
      .where(and(inArray(runMetrics.run_id, runIds), inArray(runMetrics.metric_key, counted)))
      .orderBy(asc(sql`rowid`))
      .all();
    for (const row of rows) {
      const list = metricsByRun.get(row.run_id);
      if (list) list.push(row);
      else metricsByRun.set(row.run_id, [row]);
    }
  }

  const replacedByRun = new Map<string, string>();
  const replacedRows = db
    .select({ runId: factoryEvents.run_id, at: max(factoryEvents.occurred_at) })
    .from(factoryEvents)
    .where(and(inArray(factoryEvents.run_id, runIds), sql`json_extract(${factoryEvents.payload_json}, '$.replacedWork') = 1`))
    .groupBy(factoryEvents.run_id)
    .all();
  for (const row of replacedRows) {
    if (row.runId !== null && row.at !== null) replacedByRun.set(row.runId, row.at);
  }

  for (const run of runs) {
    const evaluated = evaluateStrictReward(formula, {
      score: run.score,
      metrics: metricsByRun.get(run.runId) ?? [],
      endedAt: run.endedAt,
      replacedAt: replacedByRun.get(run.runId) ?? null,
    });
    if (evaluated) results.set(run.runId, evaluated);
  }
  return results;
};

/**
 * Latest `metric_recorded` timestamp (not `observed_at`) for the winning measurements (and `score`
 * rescores when `scoreWeight > 0`) on the given runs. Ignores out-of-window or superseded measurements
 * whose `metricId` did not win, while still supporting legacy `metric_recorded` events without `metricId`.
 */
export const latestRewardMetricRecordedAt = (
  db: ControlPlaneSqlite,
  factoryId: string,
  query: {
    readonly runIds: ReadonlyArray<string>;
    readonly winningMetricIds: ReadonlyArray<string>;
    readonly metricKeys: ReadonlyArray<string>;
    readonly includeScore: boolean;
  },
): ReadonlyMap<string, string> => {
  const latest = new Map<string, string>();
  const { runIds, winningMetricIds, metricKeys, includeScore } = query;
  if (runIds.length === 0 || metricKeys.length === 0) return latest;
  const keyList = sql.join(
    metricKeys.map((key) => sql`${key}`),
    sql`, `,
  );
  const winningFilter =
    winningMetricIds.length > 0
      ? sql`(json_extract(${factoryEvents.payload_json}, '$.metricId') IN (${sql.join(
          winningMetricIds.map((id) => sql`${id}`),
          sql`, `,
        )}) OR json_extract(${factoryEvents.payload_json}, '$.metricId') IS NULL${
          includeScore ? sql` OR json_extract(${factoryEvents.payload_json}, '$.metricKey') = ${SCORE_METRIC}` : sql``
        })`
      : sql`json_extract(${factoryEvents.payload_json}, '$.metricId') IS NULL`;
  const rows = db
    .select({ runId: factoryEvents.run_id, at: max(factoryEvents.occurred_at) })
    .from(factoryEvents)
    .where(
      and(
        eq(factoryEvents.factory_id, factoryId),
        eq(factoryEvents.event_type, "metric_recorded"),
        inArray(factoryEvents.run_id, runIds),
        sql`json_extract(${factoryEvents.payload_json}, '$.metricKey') IN (${keyList})`,
        winningFilter,
      ),
    )
    .groupBy(factoryEvents.run_id)
    .all();
  for (const row of rows) {
    if (row.runId !== null && row.at !== null) latest.set(row.runId, row.at);
  }
  return latest;
};
