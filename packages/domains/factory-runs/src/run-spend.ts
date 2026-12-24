/** What a run's stages cost: the spend ledger, and the totals kept on the run and on its arm. */
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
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

/** The stage of an attempt that an entry is for, as `entryId` has it. */
const stageOf = (id: string, runId: string): { readonly attempt: number; readonly stageId: string } | undefined => {
  const start = `spd_${runId}_a`;
  const [, attempt, stageId] = (id.startsWith(start) ? /^(\d+)_(.*)$/su.exec(id.slice(start.length)) : null) ?? [];
  return attempt === undefined || stageId === undefined ? undefined : { attempt: Number(attempt), stageId };
};

/** All that was paid for these runs, each amount with the stage of an attempt that it was for, if its entry names one. */
export const billedOfRuns = (db: ControlPlaneSqlite, runIds: ReadonlyArray<string>) =>
  db
    .select({ id: spendEntries.id, runId: spendEntries.run_id, millicents: spendEntries.millicents })
    .from(spendEntries)
    .where(and(inArray(spendEntries.run_id, [...runIds]), eq(spendEntries.cost_kind, "billed")))
    .all()
    .flatMap(({ id, runId, millicents }) => (runId === null ? [] : [{ runId, millicents, stage: stageOf(id, runId) }]));

/** What was paid for the runs of a factory from one instant until another, which is left out, whenever each run started. */
export const billedOfFactory = (
  db: ControlPlaneSqlite,
  { factoryId, armRefs, from, until }: { readonly factoryId: string; readonly armRefs?: ReadonlyArray<string> | undefined; readonly from?: string | undefined; readonly until?: string | undefined },
): number =>
  db
    .select({ total: sql`COALESCE(SUM(${spendEntries.millicents}), 0)`.mapWith(Number) })
    .from(spendEntries)
    .where(
      and(
        eq(spendEntries.factory_id, factoryId),
        eq(spendEntries.cost_kind, "billed"),
        from === undefined ? undefined : gte(spendEntries.created_at, from),
        until === undefined ? undefined : lt(spendEntries.created_at, until),
        armRefs === undefined
          ? undefined
          : inArray(spendEntries.run_id, db.select({ id: factoryRuns.id }).from(factoryRuns).where(and(eq(factoryRuns.factory_id, factoryId), inArray(factoryRuns.arm_id, [...armRefs])))),
      ),
    )
    .get()?.total ?? 0;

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

/** Add to what the arm of a run (by id or slug) has. The domain of arms depends on this one, so its table is written here as SQL text. */
export const addToArm = (
  db: ControlPlaneSqlite,
  { factory_id, arm_id }: Pick<typeof factoryRuns.$inferSelect, "factory_id" | "arm_id">,
  column: "trials" | "total_cost_millicents",
  more: number,
  at: string,
): void => {
  const figure = sql.identifier(column);
  db.run(sql`UPDATE bandit_arms SET ${figure} = ${figure} + ${more}, updated_at = ${at} WHERE factory_id = ${factory_id} AND (id = ${arm_id} OR slug = ${arm_id})`);
};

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
  addToArm(db, spend, "total_cost_millicents", cost, at);
  return true;
};
