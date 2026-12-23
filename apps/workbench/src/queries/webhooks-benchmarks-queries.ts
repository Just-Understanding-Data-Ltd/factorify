import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer, Schema } from "effect";
import { Command, Query } from "effect/ui";
import { WorkbenchApiError } from "@wb/domain/errors";
import {
  ApiAckResponseSchema,
  BenchmarkCaseAddedSchema,
  BenchmarkPromoteResultSchema,
  BenchmarkRunResultSchema,
  BenchmarkSuiteCreatedSchema,
  BenchmarkSuiteDetailViewSchema,
  BenchmarkSuiteSummarySchema,
} from "@wb/domain/types";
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
  success: Schema.Array(BenchmarkSuiteSummarySchema),
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [BenchmarksTag],
}) {
  static readonly layer = this.toLayer(api.listBenchmarks);
}

export class BenchmarkDetailQuery extends Query.Service<BenchmarkDetailQuery>()("workbench/BenchmarkDetail", {
  args: { suiteId: Schema.String },
  success: BenchmarkSuiteDetailViewSchema,
  error: WorkbenchApiError,
  staleTime: "5 seconds",
  tags: [BenchmarksTag],
}) {
  static readonly layer = this.toLayer(({ suiteId }) => api.getBenchmarkDetail(suiteId));
}

export class CreateBenchmarkSuiteCommand extends Command.Service<CreateBenchmarkSuiteCommand>()(
  "workbench/CreateBenchmarkSuite",
  {
    args: { name: Schema.String, factoryId: Schema.String, description: Schema.String },
    success: BenchmarkSuiteCreatedSchema,
    error: WorkbenchApiError,
    invalidates: () => [BenchmarksTag],
  },
) {
  static readonly layer = this.toLayer((suite) =>
    api.createBenchmarkSuite({ ...suite, description: suite.description || undefined }));
}

export class AddRunToBenchmarkCommand extends Command.Service<AddRunToBenchmarkCommand>()(
  "workbench/AddRunToBenchmark",
  {
    args: { suiteId: Schema.String, runId: Schema.String },
    success: BenchmarkCaseAddedSchema,
    error: WorkbenchApiError,
    invalidates: () => [BenchmarksTag],
  },
) {
  static readonly layer = this.toLayer(({ suiteId, runId }) => api.addRunToBenchmark(suiteId, runId));
}

export class RemoveBenchmarkCaseCommand extends Command.Service<RemoveBenchmarkCaseCommand>()(
  "workbench/RemoveBenchmarkCase",
  {
    args: { suiteId: Schema.String, caseId: Schema.String },
    success: ApiAckResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [BenchmarksTag],
  },
) {
  static readonly layer = this.toLayer(({ suiteId, caseId }) => api.removeBenchmarkCase(suiteId, caseId));
}

export class RunBenchmarkSuiteCommand extends Command.Service<RunBenchmarkSuiteCommand>()(
  "workbench/RunBenchmarkSuite",
  {
    args: { suiteId: Schema.String, armIds: Schema.optional(Schema.Array(Schema.String)) },
    success: BenchmarkRunResultSchema,
    error: WorkbenchApiError,
    invalidates: () => [BenchmarksTag],
  },
) {
  static readonly layer = this.toLayer(({ suiteId, armIds }) => api.runBenchmarkSuite(suiteId, armIds));
}

export class PromoteBenchmarkArmCommand extends Command.Service<PromoteBenchmarkArmCommand>()(
  "workbench/PromoteBenchmarkArm",
  {
    args: { suiteId: Schema.String, armId: Schema.String },
    success: BenchmarkPromoteResultSchema,
    error: WorkbenchApiError,
    invalidates: () => [BenchmarksTag, BanditsTag],
  },
) {
  static readonly layer = this.toLayer(({ suiteId, armId }) => api.promoteBenchmarkArm(suiteId, armId));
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
