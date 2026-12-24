import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { asking } from "@wb/lib/queries";
import { BanditsTag, BenchmarksTag } from "@wb/lib/tags";

export class BenchmarksListQuery extends Query.Service<BenchmarksListQuery>()("workbench/BenchmarksList", {
  args: {},
  success: cp.benchmarks.listBenchmarks.output.fields.suites,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [BenchmarksTag],
}) {
  static readonly layer = this.toLayer(() => Effect.map(api.ask(cp.benchmarks.listBenchmarks, {}), ({ suites }) => suites));
}

export class BenchmarkDetailQuery extends Query.Service<BenchmarkDetailQuery>()("workbench/BenchmarkDetail", {
  args: cp.benchmarks.getBenchmark.input.fields,
  success: cp.benchmarks.getBenchmark.output,
  error: WorkbenchApiError,
  staleTime: "5 seconds",
  tags: [BenchmarksTag],
}) {
  static readonly layer = this.toLayer((suite) => api.ask(cp.benchmarks.getBenchmark, suite));
}

export class CreateBenchmarkSuiteCommand extends Command.Service<CreateBenchmarkSuiteCommand>()("workbench/CreateBenchmarkSuite", asking(cp.benchmarks.createBenchmark, [BenchmarksTag])) {
  static readonly layer = this.toLayer((suite) => api.ask(cp.benchmarks.createBenchmark, suite));
}

export class RemoveBenchmarkCaseCommand extends Command.Service<RemoveBenchmarkCaseCommand>()("workbench/RemoveBenchmarkCase", asking(cp.benchmarks.removeBenchmarkCase, [BenchmarksTag])) {
  static readonly layer = this.toLayer((frozen) => api.ask(cp.benchmarks.removeBenchmarkCase, frozen));
}

export class RunBenchmarkSuiteCommand extends Command.Service<RunBenchmarkSuiteCommand>()("workbench/RunBenchmarkSuite", asking(cp.benchmarks.replayBenchmark, [BenchmarksTag])) {
  static readonly layer = this.toLayer((suite) => api.ask(cp.benchmarks.replayBenchmark, suite));
}

export class PromoteBenchmarkArmCommand extends Command.Service<PromoteBenchmarkArmCommand>()("workbench/PromoteBenchmarkArm", asking(cp.benchmarks.promoteBenchmarkArm, [BenchmarksTag, BanditsTag])) {
  static readonly layer = this.toLayer((arm) => api.ask(cp.benchmarks.promoteBenchmarkArm, arm));
}

export const BenchmarksQueriesLayer = Layer.mergeAll(
  BenchmarksListQuery.layer,
  BenchmarkDetailQuery.layer,
  CreateBenchmarkSuiteCommand.layer,
  RemoveBenchmarkCaseCommand.layer,
  RunBenchmarkSuiteCommand.layer,
  PromoteBenchmarkArmCommand.layer,
);
