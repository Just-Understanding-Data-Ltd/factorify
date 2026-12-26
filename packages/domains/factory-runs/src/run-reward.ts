/** What runs earn their arms, by the reward formula of their factory if it has one. Everything here joins the caller's transaction. */
import { and, asc, desc, eq, exists, inArray, isNull, max, or, type SQL, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { type RewardFormula, RewardFormulaSchema, SCORE_METRIC } from "@factorify/sdk/factory-settings";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { eventTypeInRun } from "./factory-event-log";
import { type KnownOfRun, rewardOf, type StrictReward, strictRewardOf } from "./metrics";
import { didRunOnFallback, ranAsMeant } from "./run-answers";
import { addToArm } from "./run-spend";
import { factoryEvents, factoryRuns, runMetrics } from "./schema";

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

/** The names of the metrics that a formula counts. */
const countedKeys = (formula: RewardFormula | undefined): Array<string> => [...new Set(formula?.metrics.map(({ metric }) => metric))];

const inPayload = (field: string): SQL => sql`json_extract(${factoryEvents.payload_json}, ${`$.${field}`})`;

/** Read what is recorded of these runs that the formula counts, and tell it of each. */
const readKnown = (db: ControlPlaneSqlite, formula: RewardFormula | undefined, runIds: ReadonlyArray<string>) => {
  const counted = countedKeys(formula);
  if (counted.length === 0) return (run: PassedRun): KnownOfRun => ({ ...run, metrics: [], replacedAt: null });
  const metrics = db
    .select()
    .from(runMetrics)
    .where(and(inArray(runMetrics.run_id, [...runIds]), inArray(runMetrics.metric_key, counted)))
    .orderBy(asc(sql`rowid`))
    .all();
  // From the event log, which outlives the journal of a closed run.
  const replaced = db
    .select({ runId: factoryEvents.run_id, at: max(factoryEvents.occurred_at) })
    .from(factoryEvents)
    .where(and(inArray(factoryEvents.run_id, [...runIds]), eq(factoryEvents.source, "control-plane"), eq(inPayload("replacedWork"), 1)))
    .groupBy(factoryEvents.run_id)
    .all();
  return ({ runId, ...run }: PassedRun): KnownOfRun => ({
    ...run,
    metrics: metrics.filter(({ run_id }) => run_id === runId),
    replacedAt: replaced.find((each) => each.runId === runId)?.at ?? null,
  });
};

const rewardBy = (db: ControlPlaneSqlite, formula: RewardFormula | undefined, run: PassedRun): number => rewardOf(formula, readKnown(db, formula, [run.runId])(run));

/** What a run earns its arm as it passes, from its score and the metrics that are in already. */
export const rewardForPassing = (db: ControlPlaneSqlite, run: PassedRun & { readonly factoryId: string }): number =>
  rewardBy(db, formulaOf(db, run.factoryId), run);

/** Count a run that a person rejects at its review as a trial of its arm that earned nothing, whatever its factory's formula. One that a fallback answered in is no trial. */
export const countRejection = (db: ControlPlaneSqlite, { runId, at }: { readonly runId: string; readonly at: string }): void => {
  if (didRunOnFallback(db, runId)) return;
  const { factory_id, arm_id } = factoryRuns;
  const run = db.update(factoryRuns).set({ arm_reward: 0 }).where(eq(factoryRuns.id, runId)).returning({ factory_id, arm_id }).get();
  addToArm(db, run, "trials", 1, at);
};

/**
 * Calculate a run's reward again, now that a person has judged it or this metric of it was recorded, and give by how
 * much its arm's reward changes. Only for a run that passed, and only when its reward goes by that metric. One that a
 * person turned down earns nothing, whatever is known of it.
 */
export const settleRunReward = (
  db: ControlPlaneSqlite,
  known: { readonly runId: string; readonly factoryId: string; readonly metricKey?: string | undefined },
): number => {
  const { runId, factoryId, metricKey } = known;
  const formula = formulaOf(db, factoryId);
  if (metricKey !== undefined && metricKey !== SCORE_METRIC && !formula?.metrics.some(({ metric }) => metric === metricKey)) return 0;
  const { rubric_score: score, human_verdict: verdict, arm_reward: earned, published_at: publishedAt, updated_at: updatedAt } = factoryRuns;
  const run = db
    .select({ score, verdict, earned, publishedAt, updatedAt })
    .from(factoryRuns)
    .where(and(eq(factoryRuns.id, runId), eq(factoryRuns.status, "passed")))
    .get();
  if (!run || run.earned === null) return 0;
  const reward = run.verdict === "bad" ? 0 : rewardBy(db, formula, { runId, score: run.score, endedAt: run.publishedAt ?? run.updatedAt });
  db.update(factoryRuns).set({ arm_reward: reward }).where(eq(factoryRuns.id, runId)).run();
  return reward - run.earned;
};

/** When a run that passed did so. */
const passedAt = sql`COALESCE(${factoryRuns.published_at}, ${factoryRuns.updated_at})`.mapWith(factoryRuns.updated_at);

export interface MeasuredRun extends StrictReward {
  readonly id: string;
  readonly title: string;
  readonly score: number | null;
  readonly humanVerdict: string | null;
  readonly passedAt: string;
}

interface MeasuredRunsQuery {
  readonly factoryId: string;
  readonly arm: { readonly id: string; readonly slug: string };
  readonly formula: RewardFormula;
  readonly limit: number;
}

/** The latest runs of an arm that passed as they were meant to, without a fallback, and of which everything is known that the formula counts, with what each earned. */
export const measuredRuns = (db: ControlPlaneSqlite, { factoryId, arm, formula, limit }: MeasuredRunsQuery): ReadonlyArray<MeasuredRun> => {
  const has = (key: string) => exists(db.select({ id: runMetrics.id }).from(runMetrics).where(and(eq(runMetrics.run_id, factoryRuns.id), eq(runMetrics.metric_key, key))));
  const { id, title, rubric_score: score, human_verdict: humanVerdict } = factoryRuns;
  const found: Array<MeasuredRun> = [];
  for (let offset = 0; ; offset += limit) {
    const page = db
      .select({ id, title, score, humanVerdict, passedAt })
      .from(factoryRuns)
      .where(and(eq(factoryRuns.factory_id, factoryId), inArray(factoryRuns.arm_id, [arm.id, arm.slug]), eq(factoryRuns.status, "passed"), ranAsMeant, ...countedKeys(formula).map(has)))
      .orderBy(desc(passedAt), desc(id))
      .limit(limit)
      .offset(offset)
      .all();
    const knownOf = readKnown(db, formula, page.map((run) => run.id));
    for (const run of page) {
      const earned = strictRewardOf(formula, knownOf({ runId: run.id, score: run.score, endedAt: run.passedAt }));
      if (earned) found.push({ ...run, ...earned });
    }
    if (found.length >= limit || page.length < limit) return found.slice(0, limit);
  }
};

/** Of the events of something being recorded (`metric_recorded`), those of what a formula counts. */
export const recordedFor = (formula: RewardFormula): SQL =>
  inArray(inPayload("metricKey"), [...countedKeys(formula), ...(formula.scoreWeight > 0 ? [SCORE_METRIC] : [])]);

/**
 * When something was last recorded that these runs earn by. It goes by the event, since a measurement can be
 * dated back, and past a measurement that no reward goes by.
 */
export const lastRecordedFor = (db: ControlPlaneSqlite, formula: RewardFormula, runs: ReadonlyArray<MeasuredRun>): string | undefined => {
  const measurements = runs.flatMap(({ metrics }) => metrics.map(({ measurement }) => measurement.id));
  const metricId = inPayload("metricId");
  return (
    db
      .select({ at: max(factoryEvents.occurred_at) })
      .from(factoryEvents)
      .where(
        and(
          inArray(factoryEvents.run_id, runs.map(({ id }) => id)),
          eq(eventTypeInRun, "metric_recorded"),
          recordedFor(formula),
          // A score has no measurement to go by, and an event from before does not say which one it was.
          or(eq(inPayload("metricKey"), SCORE_METRIC), isNull(metricId), inArray(metricId, measurements)),
        ),
      )
      .get()?.at ?? undefined
  );
};
