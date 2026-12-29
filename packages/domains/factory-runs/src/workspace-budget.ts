/**
 * What the budget of a workspace means for its runs. A workspace without a budget is never looked at here beyond the one
 * read that finds none, so nothing changes for it.
 *
 * - **Starting**: once the cap of the month is spent, nothing is started for the workspace (INV-DISPATCH-120).
 * - **Claiming**: its queued runs wait while the cap of the month is spent, or may be by its runs under way, and while
 *   as many of its runs are running as may (INV-DISPATCH-121).
 * - **Carrying out**: a step is told how far its run may go, and a run whose budget is used up starts no further step
 *   (INV-DISPATCH-122).
 *
 * A month is a calendar month of UTC. What a run cost is counted once, by the entries of the ledger: a run that another
 * started has entries of its own, and its parent's hold none of them.
 */
import { and, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { spendEntries, workspaceBudgets } from "@domains/spend/schema";
import {
  isSpent,
  readWorkspaceBudget,
  type SpentCap,
  spentCapDetails,
  spentCapMessage,
  usdOf,
  utcMonthOf,
  type WorkspaceBudgetRow,
  type WorkspaceUsage,
} from "@domains/spend";
import { type ControlPlaneError, type ControlPlaneSqlite, refuse } from "@factorify/runtime";
import { billedOfWorkspace } from "./run-spend";
import { OPEN_RUN_STATUSES } from "./run-status";
import { factoryRuns } from "./schema";

const sum = (column: typeof factoryRuns.cost_millicents | typeof spendEntries.millicents) => sql`COALESCE(SUM(${column}), 0)`.mapWith(Number);
const count = sql`COUNT(*)`.mapWith(Number);

const budgetOf = (db: ControlPlaneSqlite, workspaceId: string): WorkspaceBudgetRow | undefined =>
  db.select().from(workspaceBudgets).where(eq(workspaceBudgets.workspace_id, workspaceId)).get();

/** What was paid for the runs of a workspace in the month of `at`. */
const spentInMonth = (db: ControlPlaneSqlite, workspaceId: string, at: string): number => {
  const { start, end } = utcMonthOf(new Date(at));
  return billedOfWorkspace(db, { workspaceId, from: start, until: end });
};

/** The cap of the month, when the workspace has one that is spent at `at`. */
const spentMonth = (db: ControlPlaneSqlite, budget: WorkspaceBudgetRow, at: string): SpentCap | undefined => {
  if (budget.monthly_cap_millicents === null) return undefined;
  const month: SpentCap = { cap: "monthly", capMillicents: budget.monthly_cap_millicents, spentMillicents: spentInMonth(db, budget.workspace_id, at) };
  return isSpent(month) ? month : undefined;
};

/**
 * Why nothing may be started for this workspace at `at`, or undefined when something may: it has no budget, no cap of
 * the month, or has not spent it. Joins the caller's transaction, so that the check and the run that it lets in are one.
 */
export const workspaceStartRefusal = (db: ControlPlaneSqlite, workspaceId: string | null | undefined, at: string): ControlPlaneError | undefined => {
  if (workspaceId === null || workspaceId === undefined) return undefined;
  const budget = budgetOf(db, workspaceId);
  const month = budget && spentMonth(db, budget, at);
  return month && refuse("budget_exceeded", spentCapMessage(workspaceId, month), spentCapDetails(workspaceId, month, utcMonthOf(new Date(at))));
};

/**
 * What a run and the runs below the same root have cost together, as far as they are of this workspace, and how many of
 * them may spend more at this moment: those that are queued or running. A run that waits, for a person, a timer or the
 * runs that it started, spends nothing meanwhile.
 */
const treeOf = (db: ControlPlaneSqlite, { id, root_run_id: root, workspace_id: workspaceId }: BudgetedRun): { readonly spent: number; readonly spending: number } => {
  const top = root ?? id;
  const tree = db
    .select({ spent: sum(factoryRuns.cost_millicents), spending: sql`COALESCE(SUM(${factoryRuns.status} IN ('queued', 'running')), 0)`.mapWith(Number) })
    .from(factoryRuns)
    .where(and(or(eq(factoryRuns.id, top), eq(factoryRuns.root_run_id, top)), workspaceId === null ? undefined : eq(factoryRuns.workspace_id, workspaceId)))
    .get();
  return { spent: tree?.spent ?? 0, spending: tree?.spending ?? 0 };
};

/** A run, as far as its workspace's budget looks at it. */
interface BudgetedRun {
  readonly id: string;
  readonly root_run_id: string | null;
  readonly workspace_id: string | null;
  readonly cost_millicents: number;
}

/** What the budget of a run's workspace leaves it at `at`. */
export interface RunBudget {
  /**
   * How far the run may go by each cap that is set: what it may have cost in all to stay within it. What is left of the
   * cap of a run is shared equally among the runs of its tree that may spend at this moment, so that runs which a run
   * started and which are carried out at once cannot pass it together.
   */
  readonly limits: ReadonlyArray<{ readonly cap: "workspace-run" | "workspace-month"; readonly millicents: number }>;
  /** A cap that is used up, so that the run starts no further step. The run's own comes first, because it is for good. */
  readonly spent: SpentCap | undefined;
}

const NO_BUDGET: RunBudget = { limits: [], spent: undefined };

/** What the budget of a run's workspace leaves it. A run of no workspace, or of one without a budget, has no limit. */
export const runBudget = (db: ControlPlaneSqlite, run: BudgetedRun, at: string): RunBudget => {
  if (run.workspace_id === null) return NO_BUDGET;
  const budget = budgetOf(db, run.workspace_id);
  if (budget === undefined) return NO_BUDGET;
  const caps: Array<SpentCap & { readonly name: RunBudget["limits"][number]["cap"]; readonly among: number }> = [];
  if (budget.per_run_cap_millicents !== null) {
    const { spent, spending } = treeOf(db, run);
    caps.push({ name: "workspace-run", cap: "per-run", capMillicents: budget.per_run_cap_millicents, spentMillicents: spent, among: Math.max(1, spending) });
  }
  if (budget.monthly_cap_millicents !== null) {
    caps.push({ name: "workspace-month", cap: "monthly", capMillicents: budget.monthly_cap_millicents, spentMillicents: spentInMonth(db, run.workspace_id, at), among: 1 });
  }
  return {
    // Its share of what is left of a cap is left to this run on top of what it has cost.
    limits: caps.map(({ name, capMillicents, spentMillicents, among }) => ({ cap: name, millicents: run.cost_millicents + Math.floor(Math.max(0, capMillicents - spentMillicents) / among) })),
    spent: caps.map(({ name: _name, among: _among, ...cap }) => cap).find(isSpent),
  };
};

/** Why a step may not start, when a cap of its run's workspace is used up. */
export const runBudgetRefusal = (workspaceId: string, spent: SpentCap): string => `${spentCapMessage(workspaceId, spent)}. Raise the budget and resume the run to go on`;

/** The limits of a budget, as they are kept. */
export interface BudgetLimits {
  readonly perRunCapMillicents: number | null;
  readonly monthlyCapMillicents: number | null;
  readonly maxConcurrentRuns: number | null;
}

/** Why the queued runs of a workspace are not claimed, with the budget that says so. */
export type WorkspaceHold = { readonly limits: BudgetLimits } & (
  | {
      readonly reason: "monthly_cap";
      /** What was paid in the month. */
      readonly spentMillicents: number;
      /** What the runs under way may still spend under the cap of a run. With what was paid, it reaches the cap. */
      readonly reservedMillicents: number;
      readonly capMillicents: number;
    }
  | { readonly reason: "concurrency"; readonly running: number; readonly atMost: number }
);

const holdOf = ({
  running,
  reserved,
  spent,
  monthlyCap,
  perRunCap,
  atMost,
}: {
  readonly running: number;
  readonly reserved: number;
  readonly spent: number;
  readonly monthlyCap: number | null;
  readonly perRunCap: number | null;
  readonly atMost: number | null;
}): WorkspaceHold | undefined => {
  const limits = { perRunCapMillicents: perRunCap, monthlyCapMillicents: monthlyCap, maxConcurrentRuns: atMost };
  // The month first: more room does not help a workspace that may buy nothing.
  if (monthlyCap !== null && spent + reserved >= monthlyCap) return { reason: "monthly_cap", spentMillicents: spent, reservedMillicents: reserved, capMillicents: monthlyCap, limits };
  return atMost !== null && running >= atMost ? { reason: "concurrency", running, atMost, limits } : undefined;
};

/**
 * The workspaces whose queued runs wait at `at`, each with why. What the runs under way may still spend under the cap of
 * a run counts against the month, as it does against the cap of a day (INV-DISPATCH-031), so that runs claimed together
 * cannot pass it together. Only workspaces that have a budget and a queued run are looked at. Joins the caller's
 * transaction: a claim takes one run, so that two claims cannot both take the last place.
 */
export const heldWorkspaces = (db: ControlPlaneSqlite, at: string, only?: string): ReadonlyMap<string, WorkspaceHold> => {
  const { start, end } = utcMonthOf(new Date(at));
  // The budget's own column, by the name of its table: a bare `workspace_id` inside these subqueries would be that of
  // the table they read, and every workspace would be held by what all of them spent.
  const budgetOfRow = sql.raw("workspace_budgets.workspace_id");
  const ofWorkspace = sql`r.workspace_id = ${budgetOfRow}`;
  const rows = db
    .select({
      workspaceId: workspaceBudgets.workspace_id,
      monthlyCap: workspaceBudgets.monthly_cap_millicents,
      perRunCap: workspaceBudgets.per_run_cap_millicents,
      atMost: workspaceBudgets.max_concurrent_runs,
      running: sql`(SELECT COUNT(*) FROM factory_runs r WHERE ${ofWorkspace} AND r.status = 'running')`.mapWith(Number),
      reserved: sql`(SELECT COALESCE(SUM(MAX(0, ${workspaceBudgets.per_run_cap_millicents} - r.cost_millicents)), 0)
        FROM factory_runs r WHERE ${ofWorkspace} AND r.status = 'running')`.mapWith(Number),
      spent: sql`CASE WHEN ${workspaceBudgets.monthly_cap_millicents} IS NULL THEN 0 ELSE (SELECT COALESCE(SUM(s.millicents), 0)
        FROM spend_entries s WHERE s.workspace_id = ${budgetOfRow} AND s.created_at >= ${start} AND s.created_at < ${end}
          AND s.cost_kind = 'billed') END`.mapWith(Number),
    })
    .from(workspaceBudgets)
    .where(
      and(
        only === undefined ? undefined : eq(workspaceBudgets.workspace_id, only),
        sql`(${workspaceBudgets.monthly_cap_millicents} IS NOT NULL OR ${workspaceBudgets.max_concurrent_runs} IS NOT NULL)`,
        only === undefined ? sql`EXISTS (SELECT 1 FROM factory_runs r WHERE ${ofWorkspace} AND r.status = 'queued')` : undefined,
      ),
    )
    .all();
  const held = new Map<string, WorkspaceHold>();
  for (const row of rows) {
    const hold = holdOf(row);
    if (hold !== undefined) held.set(row.workspaceId, hold);
  }
  return held;
};

/** What a workspace has spent in the month of `at`, what its budget leaves, and which of its runs are open. */
export const workspaceUsage = (db: ControlPlaneSqlite, workspaceId: string, at: string): WorkspaceUsage => {
  const period = utcMonthOf(new Date(at));
  const ofWorkspace = eq(factoryRuns.workspace_id, workspaceId);
  const paid = db
    .select({ factoryId: factoryRuns.factory_id, spent: sum(spendEntries.millicents), runs: sql`COUNT(DISTINCT ${spendEntries.run_id})`.mapWith(Number) })
    .from(spendEntries)
    .innerJoin(factoryRuns, eq(factoryRuns.id, spendEntries.run_id))
    .where(and(eq(spendEntries.workspace_id, workspaceId), eq(spendEntries.cost_kind, "billed"), gte(spendEntries.created_at, period.start), lt(spendEntries.created_at, period.end)))
    .groupBy(factoryRuns.factory_id)
    .all();
  const open = db
    .select({ factoryId: factoryRuns.factory_id, status: factoryRuns.status, runs: count })
    .from(factoryRuns)
    .where(and(ofWorkspace, inArray(factoryRuns.status, [...OPEN_RUN_STATUSES])))
    .groupBy(factoryRuns.factory_id, factoryRuns.status)
    .all();
  const openOf = (factoryId?: string, status?: string): number =>
    open.reduce((total, row) => ((factoryId === undefined || row.factoryId === factoryId) && (status === undefined || row.status === status) ? total + row.runs : total), 0);
  const spentMillicents = paid.reduce((total, { spent }) => total + spent, 0);
  const capMillicents = budgetOf(db, workspaceId)?.monthly_cap_millicents ?? null;
  const factoryIds = [...new Set([...paid.map(({ factoryId }) => factoryId), ...open.map(({ factoryId }) => factoryId)])];
  return {
    workspaceId,
    period,
    spentUsd: usdOf(spentMillicents),
    budget: readWorkspaceBudget(db, workspaceId) ?? null,
    remainingUsd: capMillicents === null ? null : usdOf(Math.max(0, capMillicents - spentMillicents)),
    exhausted: capMillicents !== null && isSpent({ capMillicents, spentMillicents }),
    activeRuns: openOf(),
    runningRuns: openOf(undefined, "running"),
    byFactory: factoryIds
      .map((factoryId) => {
        const ofFactory = paid.find((row) => row.factoryId === factoryId);
        return { factoryId, spentUsd: usdOf(ofFactory?.spent ?? 0), runs: ofFactory?.runs ?? 0, activeRuns: openOf(factoryId) };
      })
      .sort((a, b) => b.spentUsd - a.spentUsd || a.factoryId.localeCompare(b.factoryId)),
  };
};
