import { Schema } from "effect";
import { WorkspaceBudgetChangeSchema, WorkspaceBudgetInputSchema, WorkspaceBudgetSchema, WorkspaceUsageSchema } from "@domains/spend/api";
import { WorkspaceIdSchema } from "@factorify/sdk/protocol";
import { contract, DELETE, Done, QueryWholeNumber, WRITE_IDEMPOTENT } from "../../platform/contract";

const WorkspaceBudgetAnswer = Schema.Struct({ workspaceId: Schema.String, budget: WorkspaceBudgetSchema });

const WorkspaceInput = Schema.Struct({
  workspaceId: WorkspaceIdSchema.annotate({ description: "The workspace, as whoever starts its runs names it with `workspaceId`. It needs no run yet." }),
});

const BUDGET_ERROR =
  "Once the monthly cap is spent, whatever would start a run for the workspace is refused with 402 and the code `budget_exceeded`, whose `details` give `capUsd`, `spentUsd`, `remainingUsd`, `periodStart` and `periodEnd`.";

const MOST_BUDGETS = 1000;

export const listWorkspaceBudgets = contract({
  id: "workspaces.listBudgets",
  summary: "List the budgets that workspaces have, by the name of the workspace.",
  details:
    "A workspace can be given a budget before its first run, and workspaces.list has only those that have runs: this has every budget there is. " +
    "`totalCount` says how many there are when `limit` left some out. workspaces.usage tells what was spent against one.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/workspace-budgets" },
  input: Schema.Struct({ limit: QueryWholeNumber(200, `How many, up to ${MOST_BUDGETS}.`, MOST_BUDGETS) }),
  output: Schema.Struct({ budgets: Schema.Array(WorkspaceBudgetSchema), totalCount: Schema.Finite }),
});

export const getWorkspaceBudget = contract({
  id: "workspaces.getBudget",
  summary: "Read the budget of a workspace: what one run may cost, what a month may cost and how many runs may run at once.",
  details: "`budget` is null for a workspace that has none, which has no limit. workspaces.usage tells what was spent against it.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/workspaces/:workspaceId/budget" },
  input: WorkspaceInput,
  output: Schema.Struct({ workspaceId: Schema.String, budget: Schema.NullOr(WorkspaceBudgetSchema) }),
});

export const setWorkspaceBudget = contract({
  id: "workspaces.setBudget",
  summary: "Give a workspace a budget, in place of the one it had.",
  details:
    "Every limit is its own and may be left out: one that is absent or null is taken off, so send all that are to hold, or change some of them with workspaces.changeBudget. " +
    "At least one is needed, and a field with another name is not read. Amounts are dollars, kept to a thousandth of a cent. " +
    "The month is the calendar month of UTC, and what a run cost counts in the month in which it was paid. " +
    `${BUDGET_ERROR} ` +
    "Queued runs of the workspace wait while the month is spent or `maxConcurrentRuns` of its runs are running, and runs.diagnose says so. " +
    "A run under way that would pass `perRunUsdCap` or the monthly cap fails with the signature `workspace_budget_exceeded`: raise the budget and runs.resume carries it on from where it stopped. " +
    "It holds from the next step of every run on.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/workspaces/:workspaceId/budget" },
  input: Schema.Struct({ ...WorkspaceInput.fields, ...WorkspaceBudgetInputSchema.fields }),
  output: WorkspaceBudgetAnswer,
  effects: WRITE_IDEMPOTENT,
});

export const changeWorkspaceBudget = contract({
  id: "workspaces.changeBudget",
  summary: "Change some limits of the budget of a workspace, and keep the others.",
  details:
    "A limit that is left out stays as it is, and null takes one off. A workspace without a budget gets one of the limits that are named. " +
    "It is refused when it names no limit, or would leave none: workspaces.removeBudget takes the budget off. What the limits mean is said at workspaces.setBudget.",
  auth: "tailscale-operator",
  http: { method: "PATCH", path: "/v1/workspaces/:workspaceId/budget" },
  input: Schema.Struct({ ...WorkspaceInput.fields, ...WorkspaceBudgetChangeSchema.fields }),
  output: WorkspaceBudgetAnswer,
  effects: WRITE_IDEMPOTENT,
});

export const removeWorkspaceBudget = contract({
  id: "workspaces.removeBudget",
  summary: "Take the budget of a workspace off, so that it has no limit again.",
  details: "Answers 404 when the workspace has none.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/workspaces/:workspaceId/budget" },
  input: WorkspaceInput,
  output: Done,
  effects: DELETE,
});

export const getWorkspaceUsage = contract({
  id: "workspaces.usage",
  summary: "Tell what a workspace has spent this month, what its budget leaves, how many of its runs are under way, and the same for each factory.",
  details: "The month is the calendar month of UTC. It answers for a workspace without a budget or without runs as well, with nothing spent.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/workspaces/:workspaceId/usage" },
  input: WorkspaceInput,
  output: WorkspaceUsageSchema,
});

export const contracts = [listWorkspaceBudgets, getWorkspaceBudget, setWorkspaceBudget, changeWorkspaceBudget, removeWorkspaceBudget, getWorkspaceUsage] as const;
