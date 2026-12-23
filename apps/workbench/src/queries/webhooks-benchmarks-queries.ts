import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer, Schema } from "effect";
import { Command, Query } from "effect/ui";
import { WorkbenchApiError } from "@wb/domain/errors";
import * as api from "@wb/lib/api-client";
import { BanditsTag, BenchmarksTag, DashboardTag, WebhooksTag, WorkflowsTag } from "./tags";
import { optStr } from "@wb/domain/field-schemas";

export class WebhooksListQuery extends Query.Service<WebhooksListQuery>()("workbench/WebhooksList", {
  args: {},
  success: cp.webhooks.listWebhooks.output.fields.triggers,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [WebhooksTag],
}) {
  static readonly layer = this.toLayer(() => Effect.map(api.ask(cp.webhooks.listWebhooks, {}), ({ triggers }) => triggers));
}

export class CreateWebhookCommand extends Command.Service<CreateWebhookCommand>()("workbench/CreateWebhook", {
  args: {
    name: Schema.String,
    factoryId: Schema.String,
    queueId: Schema.String,
    armId: Schema.String,
    filterPath: optStr,
    filterValue: optStr,
  },
  success: cp.webhooks.createWebhook.output,
  error: WorkbenchApiError,
  invalidates: () => [WebhooksTag],
}) {
  static readonly layer = this.toLayer(({ filterPath, filterValue, ...webhook }) =>
    api.ask(cp.webhooks.createWebhook, {
      ...webhook,
      filterRules: filterPath && filterValue ? [{ path: filterPath, op: "eq", value: filterValue }] : undefined,
    }));
}

export class ToggleWebhookCommand extends Command.Service<ToggleWebhookCommand>()("workbench/ToggleWebhook", {
  args: { triggerId: Schema.String, enabled: Schema.Boolean },
  success: cp.webhooks.updateWebhook.output,
  error: WorkbenchApiError,
  invalidates: () => [WebhooksTag],
}) {
  static readonly layer = this.toLayer((change) => api.ask(cp.webhooks.updateWebhook, change));
}

export class DeleteWebhookCommand extends Command.Service<DeleteWebhookCommand>()("workbench/DeleteWebhook", {
  args: cp.webhooks.deleteWebhook.input.fields,
  success: cp.webhooks.deleteWebhook.output,
  error: WorkbenchApiError,
  invalidates: () => [WebhooksTag],
}) {
  static readonly layer = this.toLayer((trigger) => api.ask(cp.webhooks.deleteWebhook, trigger));
}

export class TestWebhookCommand extends Command.Service<TestWebhookCommand>()("workbench/TestWebhook", {
  args: { triggerId: Schema.String },
  success: cp.webhooks.testWebhook.output,
  error: WorkbenchApiError,
  invalidates: () => [WebhooksTag, WorkflowsTag, DashboardTag],
}) {
  static readonly layer = this.toLayer(({ triggerId }) => api.ask(cp.webhooks.testWebhook, { triggerId, rawBody: "{}" }));
}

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

export const WebhooksBenchmarksLayer = Layer.mergeAll(
  WebhooksListQuery.layer,
  CreateWebhookCommand.layer,
  ToggleWebhookCommand.layer,
  DeleteWebhookCommand.layer,
  TestWebhookCommand.layer,
  BenchmarksListQuery.layer,
  BenchmarkDetailQuery.layer,
  CreateBenchmarkSuiteCommand.layer,
  AddRunToBenchmarkCommand.layer,
  RemoveBenchmarkCaseCommand.layer,
  RunBenchmarkSuiteCommand.layer,
  PromoteBenchmarkArmCommand.layer,
);
