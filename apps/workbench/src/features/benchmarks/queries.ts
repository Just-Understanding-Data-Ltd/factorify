import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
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

export class CreateBenchmarkSuiteCommand extends Command.Service<CreateBenchmarkSuiteCommand>()("workbench/CreateBenchmarkSuite", {
  args: cp.benchmarks.createBenchmark.input.fields,
  success: cp.benchmarks.createBenchmark.output,
  error: WorkbenchApiError,
  invalidates: () => [BenchmarksTag],
}) {
  static readonly layer = this.toLayer((suite) => api.ask(cp.benchmarks.createBenchmark, suite));
}

export class AddRunToBenchmarkCommand extends Command.Service<AddRunToBenchmarkCommand>()("workbench/AddRunToBenchmark", {
  args: cp.benchmarks.addBenchmarkCase.input.fields,
  success: cp.benchmarks.addBenchmarkCase.output,
  error: WorkbenchApiError,
  invalidates: () => [BenchmarksTag],
}) {
  static readonly layer = this.toLayer((run) => api.ask(cp.benchmarks.addBenchmarkCase, run));
}

export class RemoveBenchmarkCaseCommand extends Command.Service<RemoveBenchmarkCaseCommand>()("workbench/RemoveBenchmarkCase", {
  args: cp.benchmarks.removeBenchmarkCase.input.fields,
  success: cp.benchmarks.removeBenchmarkCase.output,
  error: WorkbenchApiError,
  invalidates: () => [BenchmarksTag],
}) {
  static readonly layer = this.toLayer((frozen) => api.ask(cp.benchmarks.removeBenchmarkCase, frozen));
}

export class RunBenchmarkSuiteCommand extends Command.Service<RunBenchmarkSuiteCommand>()("workbench/RunBenchmarkSuite", {
  args: cp.benchmarks.replayBenchmark.input.fields,
  success: cp.benchmarks.replayBenchmark.output,
  error: WorkbenchApiError,
  invalidates: () => [BenchmarksTag],
}) {
  static readonly layer = this.toLayer((suite) => api.ask(cp.benchmarks.replayBenchmark, suite));
}

export class PromoteBenchmarkArmCommand extends Command.Service<PromoteBenchmarkArmCommand>()("workbench/PromoteBenchmarkArm", {
  args: cp.benchmarks.promoteBenchmarkArm.input.fields,
  success: cp.benchmarks.promoteBenchmarkArm.output,
  error: WorkbenchApiError,
  invalidates: () => [BenchmarksTag, BanditsTag],
}) {
  static readonly layer = this.toLayer((arm) => api.ask(cp.benchmarks.promoteBenchmarkArm, arm));
}

export const BenchmarksQueriesLayer = Layer.mergeAll(
  BenchmarksListQuery.layer,
  BenchmarkDetailQuery.layer,
  CreateBenchmarkSuiteCommand.layer,
  AddRunToBenchmarkCommand.layer,
  RemoveBenchmarkCaseCommand.layer,
  RunBenchmarkSuiteCommand.layer,
  PromoteBenchmarkArmCommand.layer,
);
