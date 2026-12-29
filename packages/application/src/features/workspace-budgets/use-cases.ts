/**
 * The budget of a workspace: what an operator, or the product in front of Factorify, sets and reads. The rules are in
 * the spend domain, and what was spent is counted in the factory-runs domain, where the runs are.
 */
import { Effect } from "effect";
import { workspaceUsage } from "@domains/factory-runs";
import { changeWorkspaceBudget as changeBudget, listWorkspaceBudgets as listBudgets, putWorkspaceBudget, readWorkspaceBudget, removeWorkspaceBudget as takeBudgetOff } from "@domains/spend";
import { attempt, inTransaction } from "@factorify/runtime";
import { refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";

export const listWorkspaceBudgets = useCase({
  ...contract.listWorkspaceBudgets,
  deps: ["db"],
  // One reading of the database, so that the list and how many there are belong together.
  run: ({ db: { orm } }, { limit }) => inTransaction(orm, (tx) => listBudgets(tx, limit), "deferred"),
});

export const getWorkspaceBudget = useCase({
  ...contract.getWorkspaceBudget,
  deps: ["db"],
  run: ({ db: { orm } }, { workspaceId }) => attempt("get", () => ({ workspaceId, budget: readWorkspaceBudget(orm, workspaceId) ?? null })),
});

export const setWorkspaceBudget = useCase({
  ...contract.setWorkspaceBudget,
  deps: ["db", "auditLog"],
  run: ({ db: { orm }, auditLog }, { workspaceId, ...limits }) =>
    Effect.gen(function* () {
      // The time that starting and claiming a run go by.
      const at = new Date().toISOString();
      const budget = yield* inTransaction(orm, (tx) => putWorkspaceBudget(tx, workspaceId, limits, at));
      const { perRunUsdCap, monthlyUsdCap, maxConcurrentRuns } = budget;
      yield* auditLog.record({ actor: "operator", action: "workspace.budget_set", resourceType: "workspace", resourceId: workspaceId, detail: { perRunUsdCap, monthlyUsdCap, maxConcurrentRuns } });
      return { workspaceId, budget };
    }),
});

export const changeWorkspaceBudget = useCase({
  ...contract.changeWorkspaceBudget,
  deps: ["db", "auditLog"],
  run: ({ db: { orm }, auditLog }, { workspaceId, ...change }) =>
    Effect.gen(function* () {
      const at = new Date().toISOString();
      // Read and written in one go, so that two changes at once each keep what the other set.
      const budget = yield* inTransaction(orm, (tx) => changeBudget(tx, workspaceId, change, at));
      const { perRunUsdCap, monthlyUsdCap, maxConcurrentRuns } = budget;
      yield* auditLog.record({ actor: "operator", action: "workspace.budget_set", resourceType: "workspace", resourceId: workspaceId, detail: { perRunUsdCap, monthlyUsdCap, maxConcurrentRuns } });
      return { workspaceId, budget };
    }),
});

export const removeWorkspaceBudget = useCase({
  ...contract.removeWorkspaceBudget,
  deps: ["db", "auditLog"],
  run: ({ db: { orm }, auditLog }, { workspaceId }) =>
    Effect.gen(function* () {
      const hadOne = yield* inTransaction(orm, (tx) => takeBudgetOff(tx, workspaceId));
      if (!hadOne) return yield* refuse("not_found", `Workspace "${workspaceId}" has no budget`);
      yield* auditLog.record({ actor: "operator", action: "workspace.budget_removed", resourceType: "workspace", resourceId: workspaceId, detail: {} });
      return { ok: true as const };
    }),
});

export const getWorkspaceUsage = useCase({
  ...contract.getWorkspaceUsage,
  deps: ["db"],
  run: ({ db: { orm } }, { workspaceId }) =>
    Effect.gen(function* () {
      // The time that starting and claiming a run go by.
      const at = new Date().toISOString();
      // One reading of the database, so that what was spent and what runs belong together.
      return yield* inTransaction(orm, (tx) => workspaceUsage(tx, workspaceId, at), "deferred");
    }),
});

export const workspaceBudgetUseCases = [listWorkspaceBudgets, getWorkspaceBudget, setWorkspaceBudget, changeWorkspaceBudget, removeWorkspaceBudget, getWorkspaceUsage] as const;
