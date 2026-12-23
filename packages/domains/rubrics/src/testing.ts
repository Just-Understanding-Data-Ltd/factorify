import { rowBuilder } from "@factorify/testing";
import { evalResults, rubrics } from "./schema";

export const createRubricsFactory = rowBuilder(rubrics);
export const createEvalResultsFactory = rowBuilder(evalResults);
