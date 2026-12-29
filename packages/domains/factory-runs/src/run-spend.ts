/** What a run's stages cost: the spend ledger, and the totals kept on the run and on its arm. */
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { spendEntries } from "@domains/spend/schema";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { addToArm, countedArmSql } from "./fallback-arms";
import { askedWorkspace } from "./run-workspace";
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
  {
    factoryId,
    armRefs,
    from,
    until,
    workspaceId,
  }: {
    readonly factoryId: string;
    readonly armRefs?: ReadonlyArray<string> | undefined;
    readonly from?: string | undefined;
    readonly until?: string | undefined;
    /** Only what was paid for the runs of this workspace. */
    readonly workspaceId?: string | undefined;
  },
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
        armRefs === undefined && workspaceId === undefined
          ? undefined
          : inArray(
              spendEntries.run_id,
              db
                .select({ id: factoryRuns.id })
                .from(factoryRuns)
                .where(
                  and(
                    eq(factoryRuns.factory_id, factoryId),
                    armRefs === undefined ? undefined : inArray(countedArmSql, [...armRefs]),
                    askedWorkspace(workspaceId),
                  ),
                ),
            ),
      ),
    )
    .get()?.total ?? 0;

/** What was paid for the runs of a workspace from one instant until another, which is left out, whenever each run started. */
export const billedOfWorkspace = (db: ControlPlaneSqlite, { workspaceId, from, until }: { readonly workspaceId: string; readonly from: string; readonly until: string }): number =>
  db
    .select({ total: sql`COALESCE(SUM(${spendEntries.millicents}), 0)`.mapWith(Number) })
    .from(spendEntries)
    .where(
      and(
        eq(spendEntries.cost_kind, "billed"),
        gte(spendEntries.created_at, from),
        lt(spendEntries.created_at, until),
        eq(spendEntries.workspace_id, workspaceId),
      ),
    )
    .get()?.total ?? 0;

/**
 * Give the spend entries from before they kept their workspace the workspace of their run. They may not be changed
 * otherwise, so the guard is taken off for it and put back by the migration that runs this. Once, on the way to version 8.
 */
export const SPEND_WORKSPACE_REPAIR = `
DROP TRIGGER IF EXISTS trg_spend_no_update;
UPDATE spend_entries SET workspace_id = (SELECT r.workspace_id FROM factory_runs r WHERE r.id = spend_entries.run_id)
  WHERE workspace_id IS NULL AND run_id IN (SELECT id FROM factory_runs WHERE workspace_id IS NOT NULL);
`;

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
      // Of its run, which never changes it.
      workspace_id: sql`(SELECT ${factoryRuns.workspace_id} FROM ${factoryRuns} WHERE ${factoryRuns.id} = ${spend.runId})`,
    })
    .onConflictDoNothing()
    .run().changes > 0;

/**
 * Record what a stage cost in the ledger, on the run and on its arm. Answers whether this report was
 * new. Joins the caller's transaction.
 */
export const recordRunSpend = (db: ControlPlaneSqlite, spend: RunSpend & { readonly arm_id: string; readonly counted_arm_id: string | null }, at: string): boolean => {
  if (!recordSpendEntry(db, spend, at)) return false;
  const cost = spend.costMillicents ?? 0;
  db.update(factoryRuns)
    .set({ cost_millicents: sql`${factoryRuns.cost_millicents} + ${cost}`, updated_at: at })
    .where(eq(factoryRuns.id, spend.runId))
    .run();
  addToArm(db, spend, "total_cost_millicents", cost, at);
  return true;
};
