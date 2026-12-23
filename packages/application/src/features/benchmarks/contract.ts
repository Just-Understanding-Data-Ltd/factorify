import { AddedBenchmarkCase, BenchmarkComparisonMatrix, BenchmarkSuite, BenchmarkSuiteDetail, BenchmarkSuiteSummary } from "@domains/factories/api";
import { Schema } from "effect";
import { contract, DELETE, WRITE } from "../../platform/contract";

const SuiteIdInput = Schema.Struct({ suiteId: Schema.String });
const Done = Schema.Struct({ ok: Schema.Literal(true) });

export const listBenchmarks = contract({
  id: "benchmarks.list",
  summary: "List every benchmark suite with its case count, run count and last winning arm.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/benchmarks" },
  input: Schema.Struct({}),
  output: Schema.Struct({ suites: Schema.Array(BenchmarkSuiteSummary) }),
});

export const createBenchmark = contract({
  id: "benchmarks.create",
  summary: "Create an empty benchmark suite for a factory.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/benchmarks", successStatus: 201 },
  input: Schema.Struct({
    name: Schema.String,
    factoryId: Schema.String,
    description: Schema.optionalKey(Schema.String),
    baselineArmId: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({ suite: BenchmarkSuite }),
  effects: WRITE,
});

export const removeBenchmarkCase = contract({
  id: "benchmarks.removeCase",
  summary: "Take one case out of a suite.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/benchmarks/:suiteId/cases/:caseId" },
  input: Schema.Struct({ ...SuiteIdInput.fields, caseId: Schema.String }),
  output: Done,
  effects: DELETE,
});

export const addBenchmarkCase = contract({
  id: "benchmarks.addCase",
  summary: "Freeze a run as a case of a suite. Suite id `auto` uses, or creates, the run's factory suite.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/benchmarks/:suiteId/cases",
    status: ({ createdNew }: { readonly createdNew: boolean }) => (createdNew ? 201 : 200),
    otherStatuses: { 201: "The run is a new case of the suite" },
  },
  input: Schema.Struct({ ...SuiteIdInput.fields, runId: Schema.String }),
  output: Schema.Struct({ ...Done.fields, ...AddedBenchmarkCase.fields }),
  effects: WRITE,
});

export const replayBenchmark = contract({
  id: "benchmarks.replay",
  summary:
    "Rank the given arms (default: up to four of the factory's arms) on a suite by an estimate from past results. No arm is run, and an arm without results gets no score.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/benchmarks/:suiteId/run" },
  input: Schema.Struct({ ...SuiteIdInput.fields, armIds: Schema.optionalKey(Schema.Array(Schema.String)) }),
  output: Schema.Struct({ ...Done.fields, runId: Schema.String, matrix: BenchmarkComparisonMatrix }),
  effects: WRITE,
});

export const promoteBenchmarkArm = contract({
  id: "benchmarks.promote",
  summary: "Make an arm of the suite's factory active in the live rotation, after it came out best in an estimate.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/benchmarks/:suiteId/promote" },
  input: Schema.Struct({ ...SuiteIdInput.fields, armId: Schema.String }),
  output: Schema.Struct({ ...Done.fields, promoted: Schema.Boolean, armId: Schema.String }),
  effects: WRITE,
});

export const getBenchmark = contract({
  id: "benchmarks.get",
  summary: "Read a suite with its cases and its latest comparisons of arms, which are estimates from past results.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/benchmarks/:suiteId" },
  input: SuiteIdInput,
  output: BenchmarkSuiteDetail,
});

export const deleteBenchmark = contract({
  id: "benchmarks.delete",
  summary: "Delete a suite with its cases and comparisons.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/benchmarks/:suiteId" },
  input: SuiteIdInput,
  output: Done,
  effects: DELETE,
});

export const contracts = [listBenchmarks, createBenchmark, removeBenchmarkCase, addBenchmarkCase, replayBenchmark, promoteBenchmarkArm, getBenchmark, deleteBenchmark] as const;
