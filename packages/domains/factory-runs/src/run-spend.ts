/** What a run's stages cost: the spend ledger, and the totals kept on the run and on its arm. */
import { sql } from "drizzle-orm";
import { type ControlPlaneSqlite, idsOf } from "@factorify/runtime";

export interface RunSpend {
  readonly runId: string;
  readonly factory_id: string;
  readonly queue_id: string;
  readonly attempt: number;
  readonly stageId: string;
  readonly costMillicents?: number | undefined;
  readonly providerId?: string | undefined;
}

const entryId = ({ runId, attempt, stageId }: Pick<RunSpend, "runId" | "attempt" | "stageId">) => `spd_${runId}_a${attempt}_${stageId}`;

/** Whether a stage of an attempt had a cost of its own. */
export const hadCost = (db: ControlPlaneSqlite, stage: Parameters<typeof entryId>[0]): boolean =>
  idsOf(db, sql`SELECT id FROM spend_entries WHERE id = ${entryId(stage)}`).length > 0;

/**
 * One spend row per (run, attempt, stage): a repeated or late report cannot count the same paid call
 * twice. Answers whether this one was new. Joins the caller's transaction.
 */
const recordSpendEntry = (db: ControlPlaneSqlite, spend: RunSpend, at: string): boolean =>
  spend.costMillicents !== undefined &&
  // Less than nothing corrects an estimate that was recorded before the real cost was known.
  spend.costMillicents !== 0 &&
  Number(
    db.run(sql`INSERT OR IGNORE INTO spend_entries (id, run_id, queue_id, factory_id, provider_id, cost_kind, millicents, units_json, created_at)
      VALUES (${entryId(spend)}, ${spend.runId}, ${spend.queue_id}, ${spend.factory_id},
        ${spend.providerId ?? "unknown"}, 'billed', ${spend.costMillicents}, '{}', ${at})`).changes,
  ) > 0;

/**
 * Record what a stage cost in the ledger, on the run and on its arm. Answers whether this report was
 * new. Joins the caller's transaction.
 */
export const recordRunSpend = (db: ControlPlaneSqlite, spend: RunSpend & { readonly arm_id: string }, at: string): boolean => {
  if (!recordSpendEntry(db, spend, at)) return false;
  const cost = spend.costMillicents ?? 0;
  db.run(sql`UPDATE factory_runs SET cost_millicents = cost_millicents + ${cost}, updated_at = ${at} WHERE id = ${spend.runId}`);
  db.run(sql`UPDATE bandit_arms SET total_cost_millicents = total_cost_millicents + ${cost}, updated_at = ${at}
    WHERE factory_id = ${spend.factory_id} AND (id = ${spend.arm_id} OR slug = ${spend.arm_id})`);
  return true;
};
