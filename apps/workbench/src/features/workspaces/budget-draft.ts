/** What the form of a budget holds: what a saved one fills it in with, what has to be put right in it, and what is sent. */
import { MAX_BUDGET_USD, MAX_CONCURRENT_RUNS } from "@factorify/application/control-plane/schemas";
import { WORKSPACE_ID_HAS, WorkspaceIdSchema } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { fmtNumber } from "@wb/lib/format";
import type { WorkspaceBudget } from "@wb/lib/types";

/** The limits as they are typed. An empty one is no limit. */
export const BudgetDraftSchema = Schema.Struct({
  workspaceId: Schema.String,
  monthly: Schema.String,
  perRun: Schema.String,
  atOnce: Schema.String,
});
export type BudgetDraft = typeof BudgetDraftSchema.Type;

/** The limits of a budget, as the control plane takes a change of them: null takes one off, and one that is left out stays. */
export const BudgetChangeSchema = Schema.Struct({
  monthlyUsdCap: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  perRunUsdCap: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  maxConcurrentRuns: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});
export type BudgetChange = typeof BudgetChangeSchema.Type;

const shown = (limit: number | null): string => (limit === null ? "" : String(limit));

export const newBudgetDraft = (workspaceId = ""): BudgetDraft => ({ workspaceId, monthly: "", perRun: "", atOnce: "" });

export const budgetDraftOf = ({ workspaceId, monthlyUsdCap, perRunUsdCap, maxConcurrentRuns }: WorkspaceBudget): BudgetDraft => ({
  workspaceId,
  monthly: shown(monthlyUsdCap),
  perRun: shown(perRunUsdCap),
  atOnce: shown(maxConcurrentRuns),
});

/** A limit as it was typed: a number, none, or why it is neither. */
type Read = { readonly limit: number | null } | { readonly wrong: string };

/** Digits with a comma before every three of them, as an amount is often written. */
const GROUPED = /^\d{1,3}(?:,\d{3})+(?=\.|$)/;
const AMOUNT = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
/** An amount is kept in thousandths of a cent. */
const MOST_DECIMALS = 5;

const readDollars = (typed: string): Read => {
  const text = typed.trim().replace(/^\$\s*/, "");
  if (typed.trim() === "") return { limit: null };
  const plain = GROUPED.test(text) ? text.replaceAll(",", "") : text;
  if (!AMOUNT.test(plain)) return { wrong: "Give dollars as a number, such as 50 or 12.50" };
  if ((plain.split(".")[1] ?? "").replace(/0+$/, "").length > MOST_DECIMALS) return { wrong: `An amount is counted to a thousandth of a cent, so it has at most ${MOST_DECIMALS} decimals` };
  const limit = Number(plain);
  return limit > MAX_BUDGET_USD ? { wrong: `At most $${MAX_BUDGET_USD.toLocaleString("en-US")}` } : { limit };
};

/** Whether an amount that was typed is a cap of nothing, which lets nothing be spent. */
export const isCapOfNothing = (typed: string): boolean => {
  const read = readDollars(typed);
  return "limit" in read && read.limit === 0;
};

const readCount = (typed: string): Read => {
  const text = typed.trim();
  if (text === "") return { limit: null };
  if (!/^\d+$/.test(text)) return { wrong: "Give a whole number, such as 3" };
  const limit = Number(text);
  if (limit < 1) return { wrong: "At least 1. Leave it empty for no limit" };
  return limit > MAX_CONCURRENT_RUNS ? { wrong: `At most ${fmtNumber(MAX_CONCURRENT_RUNS)}` } : { limit };
};

const isWorkspaceId = Schema.is(WorkspaceIdSchema);

/** What is wrong with each field, by its name in the draft. */
type Wrong = { readonly [Field in keyof BudgetDraft]?: string };

interface BudgetReading {
  readonly wrong: Wrong;
  /** What keeps it from being sent, where no field says so. */
  readonly lacks?: string;
  /** The workspace of a new one, as it is sent. */
  readonly workspaceId?: string;
  /** The limits that differ from the saved ones: none when nothing was changed. Absent while it cannot be sent. */
  readonly change?: BudgetChange;
}

/**
 * What the form says and sends. `saved` is the budget as it was when the form was opened, or null for a workspace that
 * has none. `taken` are the workspaces that have a budget, which a new one cannot be for.
 */
export const readBudgetDraft = (draft: BudgetDraft, saved: WorkspaceBudget | null, taken: ReadonlyArray<string>): BudgetReading => {
  const [monthly, perRun, atOnce] = [readDollars(draft.monthly), readDollars(draft.perRun), readCount(draft.atOnce)];
  const workspaceId = draft.workspaceId.trim();
  const named =
    saved !== null || workspaceId === ""
      ? undefined
      : !isWorkspaceId(workspaceId)
        ? `A workspace id has ${WORKSPACE_ID_HAS}`
        : taken.includes(workspaceId)
          ? "It has a budget already. Change that one in the list"
          : undefined;
  const wrong: Wrong = {
    ...(named === undefined ? {} : { workspaceId: named }),
    ...("wrong" in monthly ? { monthly: monthly.wrong } : {}),
    ...("wrong" in perRun ? { perRun: perRun.wrong } : {}),
    ...("wrong" in atOnce ? { atOnce: atOnce.wrong } : {}),
  };
  if ("wrong" in monthly || "wrong" in perRun || "wrong" in atOnce || named !== undefined) return { wrong };
  if (saved === null && workspaceId === "") return { wrong, lacks: "Name the workspace" };
  if (monthly.limit === null && perRun.limit === null && atOnce.limit === null) {
    return { wrong, lacks: saved === null ? "Give at least one limit" : "A budget has at least one limit. To have none, remove the budget instead." };
  }
  const change: BudgetChange = {
    ...(monthly.limit === (saved?.monthlyUsdCap ?? null) ? {} : { monthlyUsdCap: monthly.limit }),
    ...(perRun.limit === (saved?.perRunUsdCap ?? null) ? {} : { perRunUsdCap: perRun.limit }),
    ...(atOnce.limit === (saved?.maxConcurrentRuns ?? null) ? {} : { maxConcurrentRuns: atOnce.limit }),
  };
  return { wrong, ...(saved === null ? { workspaceId } : {}), change };
};
