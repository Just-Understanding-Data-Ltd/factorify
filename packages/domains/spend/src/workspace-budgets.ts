/**
 * The budget of a workspace: what one run of it may cost, what all of them may cost in a month, and how many may run
 * at once. A workspace without one has no limit. What was spent is counted where the runs are, in the factory-runs
 * domain: here is what is kept, and what a number that was counted means against it.
 */
import { asc, count, eq } from "drizzle-orm";
import { type ControlPlaneError, type ControlPlaneSqlite, refuse } from "@factorify/runtime";
import { millicentsOf, usdOf, type WorkspaceBudget, type WorkspaceBudgetInput } from "./api";
import { workspaceBudgets } from "./schema";

export type WorkspaceBudgetRow = typeof workspaceBudgets.$inferSelect;

/** The table of `workspaceBudgets`, for the database to be made with. */
export const WORKSPACE_BUDGETS_DDL = `
CREATE TABLE IF NOT EXISTS workspace_budgets (
  workspace_id TEXT PRIMARY KEY,
  per_run_cap_millicents INTEGER,
  monthly_cap_millicents INTEGER,
  max_concurrent_runs INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const toView = (row: WorkspaceBudgetRow): WorkspaceBudget => ({
  workspaceId: row.workspace_id,
  perRunUsdCap: row.per_run_cap_millicents === null ? null : usdOf(row.per_run_cap_millicents),
  monthlyUsdCap: row.monthly_cap_millicents === null ? null : usdOf(row.monthly_cap_millicents),
  maxConcurrentRuns: row.max_concurrent_runs,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** The budget of a workspace as it is kept, or undefined when it has none. Joins the caller's transaction. */
export const findWorkspaceBudget = (db: ControlPlaneSqlite, workspaceId: string): WorkspaceBudgetRow | undefined =>
  db.select().from(workspaceBudgets).where(eq(workspaceBudgets.workspace_id, workspaceId)).get();

/** The same, as it is told. */
export const readWorkspaceBudget = (db: ControlPlaneSqlite, workspaceId: string): WorkspaceBudget | undefined => {
  const row = findWorkspaceBudget(db, workspaceId);
  return row && toView(row);
};

/**
 * The budgets that there are, by the name of their workspace, and how many when `limit` left some out. One is of a
 * workspace that may have no run yet, which no list of runs knows of.
 */
export const listWorkspaceBudgets = (db: ControlPlaneSqlite, limit: number): { readonly budgets: ReadonlyArray<WorkspaceBudget>; readonly totalCount: number } => ({
  budgets: db.select().from(workspaceBudgets).orderBy(asc(workspaceBudgets.workspace_id)).limit(limit).all().map(toView),
  totalCount: db.select({ total: count() }).from(workspaceBudgets).get()?.total ?? 0,
});

/**
 * Give a workspace this budget in place of the one it had. A limit that is left out is taken off. Joins the caller's
 * transaction.
 */
export const putWorkspaceBudget = (db: ControlPlaneSqlite, workspaceId: string, budget: WorkspaceBudgetInput, at: string): WorkspaceBudget | ControlPlaneError => {
  const given = [budget.perRunUsdCap, budget.monthlyUsdCap, budget.maxConcurrentRuns].filter((limit) => limit !== undefined && limit !== null);
  // A field whose name is not known is left out of what is read, and would otherwise take every limit off unseen.
  if (given.length === 0) return refuse("bad_request", "Name at least one of perRunUsdCap, monthlyUsdCap and maxConcurrentRuns. A budget without a limit is none: take it off with workspaces.removeBudget instead");
  for (const usd of [budget.perRunUsdCap, budget.monthlyUsdCap]) {
    // Kept, it would be a cap of nothing, which is not what was asked for.
    if (typeof usd === "number" && usd > 0 && millicentsOf(usd) === 0) {
      return refuse("bad_request", `${usd} dollars is less than a thousandth of a cent, the least that is counted. Give 0 to let nothing be spent`);
    }
  }
  const limits = {
    per_run_cap_millicents: budget.perRunUsdCap === undefined || budget.perRunUsdCap === null ? null : millicentsOf(budget.perRunUsdCap),
    monthly_cap_millicents: budget.monthlyUsdCap === undefined || budget.monthlyUsdCap === null ? null : millicentsOf(budget.monthlyUsdCap),
    max_concurrent_runs: budget.maxConcurrentRuns ?? null,
    updated_at: at,
  };
  const [row] = db
    .insert(workspaceBudgets)
    .values({ workspace_id: workspaceId, ...limits, created_at: at })
    .onConflictDoUpdate({ target: workspaceBudgets.workspace_id, set: limits })
    .returning()
    .all();
  return toView(row ?? { workspace_id: workspaceId, ...limits, created_at: at });
};

/**
 * Change some limits of the budget of a workspace and keep the others: one that is left out stays, and null takes one
 * off. A workspace without a budget gets one of what is named. Joins the caller's transaction.
 */
export const changeWorkspaceBudget = (db: ControlPlaneSqlite, workspaceId: string, change: WorkspaceBudgetInput, at: string): WorkspaceBudget | ControlPlaneError => {
  if (change.perRunUsdCap === undefined && change.monthlyUsdCap === undefined && change.maxConcurrentRuns === undefined) {
    return refuse("bad_request", "Name at least one of perRunUsdCap, monthlyUsdCap and maxConcurrentRuns to change");
  }
  const had = readWorkspaceBudget(db, workspaceId);
  const next = {
    perRunUsdCap: change.perRunUsdCap === undefined ? (had?.perRunUsdCap ?? null) : change.perRunUsdCap,
    monthlyUsdCap: change.monthlyUsdCap === undefined ? (had?.monthlyUsdCap ?? null) : change.monthlyUsdCap,
    maxConcurrentRuns: change.maxConcurrentRuns === undefined ? (had?.maxConcurrentRuns ?? null) : change.maxConcurrentRuns,
  };
  if (next.perRunUsdCap === null && next.monthlyUsdCap === null && next.maxConcurrentRuns === null) {
    return refuse("bad_request", `That would leave workspace "${workspaceId}" without a limit. Take its budget off with workspaces.removeBudget instead`);
  }
  return putWorkspaceBudget(db, workspaceId, next, at);
};

/** Take the budget of a workspace off. Answers whether it had one. Joins the caller's transaction. */
export const removeWorkspaceBudget = (db: ControlPlaneSqlite, workspaceId: string): boolean =>
  Number(db.delete(workspaceBudgets).where(eq(workspaceBudgets.workspace_id, workspaceId)).run().changes) > 0;

/** When the calendar month of UTC that `at` is in began, and when the next begins. Every monthly cap counts by these. */
export const utcMonthOf = (at: Date): { readonly start: string; readonly end: string } => {
  const [year, month] = [at.getUTCFullYear(), at.getUTCMonth()];
  return { start: new Date(Date.UTC(year, month, 1)).toISOString(), end: new Date(Date.UTC(year, month + 1, 1)).toISOString() };
};

/** A cap of a workspace's budget that is used up, and by how much. */
export interface SpentCap {
  readonly cap: "per-run" | "monthly";
  readonly capMillicents: number;
  readonly spentMillicents: number;
}

/** A cap is used up once as much as it was spent. So one of 0 is used up from the start. */
export const isSpent = ({ capMillicents, spentMillicents }: Pick<SpentCap, "capMillicents" | "spentMillicents">): boolean => spentMillicents >= capMillicents;

/** An amount as it is said: to the cent, or as finely as it is counted when it is less than one, so that a small one is not said to be nothing. */
export const dollarsSaid = (millicents: number): string => `$${millicents === 0 || millicents >= 1000 ? usdOf(millicents).toFixed(2) : usdOf(millicents).toFixed(5).replace(/0+$/, "")}`;

/** What is said of a cap that is used up, to whoever asked for more. A cap of nothing is not lifted by a new month. */
export const spentCapMessage = (workspaceId: string, { cap, capMillicents, spentMillicents }: SpentCap): string => {
  if (cap === "monthly") {
    return capMillicents === 0
      ? `Workspace "${workspaceId}" has a monthly budget of $0.00, so nothing is started for it until the budget is raised`
      : `Workspace "${workspaceId}" has spent ${dollarsSaid(spentMillicents)} of its monthly budget of ${dollarsSaid(capMillicents)}. Nothing more is started for it until the budget is raised or the next month (UTC) begins`;
  }
  return capMillicents === 0
    ? `A run of workspace "${workspaceId}" may cost $0.00, so none of its steps begins`
    : `This run and the runs that it started have cost ${dollarsSaid(spentMillicents)} of the ${dollarsSaid(capMillicents)} that a run of workspace "${workspaceId}" may cost`;
};

/** What a program reads of a cap that is used up, beside the message. */
export const spentCapDetails = (workspaceId: string, { cap, capMillicents, spentMillicents }: SpentCap, period?: { readonly start: string; readonly end: string }) => ({
  workspaceId,
  cap,
  capUsd: usdOf(capMillicents),
  spentUsd: usdOf(spentMillicents),
  remainingUsd: usdOf(Math.max(0, capMillicents - spentMillicents)),
  ...(period === undefined ? {} : { periodStart: period.start, periodEnd: period.end }),
});
