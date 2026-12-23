import { rowBuilder } from "@factorify/testing";
import { spendEntries, stepUsage } from "./schema";

export const createSpendEntriesFactory = rowBuilder(spendEntries);
export const createStepUsageFactory = rowBuilder(stepUsage);
