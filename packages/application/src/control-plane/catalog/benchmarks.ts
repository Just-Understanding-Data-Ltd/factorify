import { Schema } from "effect";
import { contract } from "./contract";

const SuiteIdInput = Schema.Struct({ suiteId: Schema.String });

/** A removal answers 404, still with `{ ok: false }`, when there was nothing to remove. */
const removedStatus = ({ ok }: { readonly ok: boolean }): number => (ok ? 200 : 404);

export const listBenchmarks = contract({
  id: "benchmarks.list",
  summary: "List every benchmark suite with its case count, run count and last winning arm.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/benchmarks" },
  input: Schema.Struct({}),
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
});

export const removeBenchmarkCase = contract({
  id: "benchmarks.removeCase",
  summary: "Take one case out of a suite. Answers 404 with ok false when the suite has no such case.",
  auth: "tailscale-operator",
  http: {
    method: "DELETE",
    path: "/v1/benchmarks/:suiteId/cases/:caseId",
    status: removedStatus,
  },
  input: Schema.Struct({ ...SuiteIdInput.fields, caseId: Schema.String }),
});

export const addBenchmarkCase = contract({
  id: "benchmarks.addCase",
  summary: "Freeze a run as a case of a suite. Suite id `auto` uses, or creates, the run's factory suite.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/benchmarks/:suiteId/cases",
    status: ({ createdNew }: { readonly createdNew: boolean }) => (createdNew ? 201 : 200),
  },
  input: Schema.Struct({ ...SuiteIdInput.fields, runId: Schema.String }),
});

export const replayBenchmark = contract({
  id: "benchmarks.replay",
  summary:
    "Rank the given arms (default: up to four of the factory's arms) on a suite by an estimate from past results. No arm is run, and an arm without results gets no score.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/benchmarks/:suiteId/run" },
  input: Schema.Struct({ ...SuiteIdInput.fields, armIds: Schema.optionalKey(Schema.Array(Schema.String)) }),
});

export const promoteBenchmarkArm = contract({
  id: "benchmarks.promote",
  summary: "Make an arm of the suite's factory active in the live rotation, after it came out best in an estimate.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/benchmarks/:suiteId/promote" },
  input: Schema.Struct({ ...SuiteIdInput.fields, armId: Schema.String }),
});

export const getBenchmark = contract({
  id: "benchmarks.get",
  summary: "Read a suite with its cases and its latest comparisons of arms, which are estimates from past results.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/benchmarks/:suiteId" },
  input: SuiteIdInput,
});

export const deleteBenchmark = contract({
  id: "benchmarks.delete",
  summary: "Delete a suite with its cases and replays. Answers 404 with ok false when there is no such suite.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/benchmarks/:suiteId", status: removedStatus },
  input: SuiteIdInput,
});

export const benchmarkContracts = [listBenchmarks, createBenchmark, removeBenchmarkCase, addBenchmarkCase, replayBenchmark, promoteBenchmarkArm, getBenchmark, deleteBenchmark] as const;