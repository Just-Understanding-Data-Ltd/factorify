import { Effect, Schema } from "effect";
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
  WebhookCreatedSchema,
  WebhookResponseSchema,
  WebhookTestResultSchema,
  WebhookTriggerViewSchema,
  type WebhookFilterRuleView,
} from "@wb/domain/types";
import { ControlPlaneClient } from "@wb/lib/api-client";
import { BanditsTag, BenchmarksTag, DashboardTag, WebhooksTag, WorkflowsTag } from "./tags";
import { optStr } from "@wb/domain/field-schemas";

export class WebhooksListQuery extends Query.Service<WebhooksListQuery>()("workbench/WebhooksList", {
  args: {},
  success: Schema.Array(WebhookTriggerViewSchema),
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [WebhooksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return () => api.listWebhooks();
    }),
  );
}

export class CreateWebhookCommand extends Command.Service<CreateWebhookCommand>()("workbench/CreateWebhook", {
  args: {
    name: Schema.String,
    factoryId: Schema.String,
    queueId: optStr,
    armId: optStr,
    signatureHeader: optStr,
    filterPath: optStr,
    filterValue: optStr,
  },
  success: WebhookCreatedSchema,
  error: WorkbenchApiError,
  invalidates: () => [WebhooksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) => {
        const filterRules: Array<WebhookFilterRuleView> =
          args.filterPath?.trim() && args.filterValue?.trim()
            ? [{ path: args.filterPath.trim(), op: "eq", value: args.filterValue.trim() }]
            : [];
        return api.createWebhook({
          name: args.name,
          factoryId: args.factoryId,
          ...(args.queueId?.trim() ? { queueId: args.queueId.trim() } : {}),
          ...(args.armId?.trim() ? { armId: args.armId.trim() } : {}),
          ...(args.signatureHeader?.trim() ? { signatureHeader: args.signatureHeader.trim() } : {}),
          ...(filterRules.length > 0 ? { filterRules } : {}),
        });
      };
    }),
  );
}

export class ToggleWebhookCommand extends Command.Service<ToggleWebhookCommand>()("workbench/ToggleWebhook", {
  args: { id: Schema.String, enabled: Schema.Boolean },
  success: WebhookResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [WebhooksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ id, enabled }) => api.updateWebhook(id, { enabled });
    }),
  );
}

export class DeleteWebhookCommand extends Command.Service<DeleteWebhookCommand>()("workbench/DeleteWebhook", {
  args: { id: Schema.String },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [WebhooksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ id }) => api.deleteWebhook(id);
    }),
  );
}

export class TestWebhookCommand extends Command.Service<TestWebhookCommand>()("workbench/TestWebhook", {
  args: { id: Schema.String },
  success: WebhookTestResultSchema,
  error: WorkbenchApiError,
  invalidates: () => [WebhooksTag, WorkflowsTag, DashboardTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ id }) => api.testWebhook(id);
    }),
  );
}

export class BenchmarksListQuery extends Query.Service<BenchmarksListQuery>()("workbench/BenchmarksList", {
  args: {},
  success: Schema.Array(BenchmarkSuiteSummarySchema),
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [BenchmarksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return () => api.listBenchmarks();
    }),
  );
}

export class BenchmarkDetailQuery extends Query.Service<BenchmarkDetailQuery>()("workbench/BenchmarkDetail", {
  args: { suiteId: Schema.String },
  success: Schema.NullOr(BenchmarkSuiteDetailViewSchema),
  error: WorkbenchApiError,
  staleTime: "5 seconds",
  tags: [BenchmarksTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ suiteId }) =>
        suiteId ? api.getBenchmarkDetail(suiteId).pipe(Effect.orElseSucceed(() => null)) : Effect.succeed(null);
    }),
  );
}

export class CreateBenchmarkSuiteCommand extends Command.Service<CreateBenchmarkSuiteCommand>()(
  "workbench/CreateBenchmarkSuite",
  {
    args: { name: Schema.String, factoryId: Schema.String, description: optStr },
    success: BenchmarkSuiteCreatedSchema,
    error: WorkbenchApiError,
    invalidates: () => [BenchmarksTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.createBenchmarkSuite({
          name: args.name,
          factoryId: args.factoryId,
          ...(args.description?.trim() ? { description: args.description.trim() } : {}),
        });
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ suiteId, runId }) => api.addRunToBenchmark(suiteId, runId);
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ suiteId, caseId }) => api.removeBenchmarkCase(suiteId, caseId);
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ suiteId, armIds }) => api.runBenchmarkSuite(suiteId, armIds);
    }),
  );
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
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ suiteId, armId }) => api.promoteBenchmarkArm(suiteId, armId);
    }),
  );
}
