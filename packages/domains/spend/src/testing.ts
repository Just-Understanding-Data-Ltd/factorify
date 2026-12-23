import { rowBuilder } from "@factorify/testing";
import { spendEntries } from "./schema";

export const createSpendEntriesFactory = rowBuilder(spendEntries);
