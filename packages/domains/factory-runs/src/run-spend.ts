/** What a run's stages cost: the spend ledger, and the totals kept on the run and on its arm. */
import { eq, sql } from "drizzle-orm";
import { spendEntries } from "@domains/spend/schema";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { factoryRuns } from "./schema";

interface RunSpend {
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
  db.select({ id: spendEntries.id }).from(spendEntries).where(eq(spendEntries.id, entryId(stage))).get() !== undefined;

/**
 * One spend row per (run, attempt, stage): a repeated or late report cannot count the same paid call
 * twice. Answers whether this one was new. Joins the caller's transaction.
 */
const recordSpendEntry = (db: ControlPlaneSqlite, spend: RunSpend, at: string): boolean =>
  spend.costMillicents !== undefined &&
  // Less than nothing corrects an estimate that was recorded before the real cost was known.
  spend.costMillicents !== 0 &&
  db
    .insert(spendEntries)
    .values({
      id: entryId(spend),
      run_id: spend.runId,
      queue_id: spend.queue_id,
      factory_id: spend.factory_id,
      provider_id: spend.providerId ?? "unknown",
      cost_kind: "billed",
      millicents: spend.costMillicents,
      created_at: at,
    })
    .onConflictDoNothing()
    .run().changes > 0;

/**
 * Record what a stage cost in the ledger, on the run and on its arm. Answers whether this report was
 * new. Joins the caller's transaction.
 */
export const recordRunSpend = (db: ControlPlaneSqlite, spend: RunSpend & { readonly arm_id: string }, at: string): boolean => {
  if (!recordSpendEntry(db, spend, at)) return false;
  const cost = spend.costMillicents ?? 0;
  db.update(factoryRuns)
    .set({ cost_millicents: sql`${factoryRuns.cost_millicents} + ${cost}`, updated_at: at })
    .where(eq(factoryRuns.id, spend.runId))
    .run();
  db.run(sql`UPDATE bandit_arms SET total_cost_millicents = total_cost_millicents + ${cost}, updated_at = ${at}
    WHERE factory_id = ${spend.factory_id} AND (id = ${spend.arm_id} OR slug = ${spend.arm_id})`);
  return true;
};
