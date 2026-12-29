import { rowBuilder } from "@factorify/testing";
import { spendEntries, stepUsage, workspaceBudgets } from "./schema";

export const createSpendEntriesFactory = rowBuilder(spendEntries);
export const createStepUsageFactory = rowBuilder(stepUsage);
export const createWorkspaceBudgetsFactory = rowBuilder(workspaceBudgets);
