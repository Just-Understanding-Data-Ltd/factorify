/** What runs earn their arms, by the reward formula of their factory if it has one. Everything here joins the caller's transaction. */
import { and, asc, eq, inArray, max, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { type RewardFormula, RewardFormulaSchema, SCORE_METRIC } from "@tx-agent-kit/sdk/factory-settings";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { rewardOf } from "./metrics";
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
