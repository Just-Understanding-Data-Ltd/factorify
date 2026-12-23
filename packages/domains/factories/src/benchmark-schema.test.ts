import { getTableColumns } from "drizzle-orm";
import { expect, it } from "vitest";
import { BenchmarkCase, BenchmarkSuite } from "./benchmark-schema";
import { benchmarkCases, benchmarkSuites } from "./schema";

it("names every column of a suite and of its cases, because the control plane sends no other", () => {
  expect(Object.keys(BenchmarkSuite.fields).sort()).toEqual(Object.keys(getTableColumns(benchmarkSuites)).sort());
  expect(Object.keys(BenchmarkCase.fields).sort()).toEqual(Object.keys(getTableColumns(benchmarkCases)).sort());
});
