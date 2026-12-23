import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer, Schema } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { optStr } from "@wb/lib/field-schemas";
import { DashboardTag, EventsTag, QueueTag, SchedulesTag, WebhooksTag, WorkflowsTag } from "@wb/lib/tags";

export class SchedulesQuery extends Query.Service<SchedulesQuery>()("workbench/Schedules", {
  success: cp.schedules.listSchedules.output,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [SchedulesTag],
}) {
  static readonly layer = this.toLayer(() => api.ask(cp.schedules.listSchedules, {}));
}

/** The queues that take new runs in, by their ids. */
export class IntakeQueuesQuery extends Query.Service<IntakeQueuesQuery>()("workbench/IntakeQueues", {
  success: Schema.Array(Schema.String),
  error: WorkbenchApiError,
  staleTime: "1 minute",
  tags: [QueueTag],
}) {
  static readonly layer = this.toLayer(() =>
    Effect.map(api.ask(cp.queues.listQueues, {}), ({ queues }) => queues.filter(({ kind }) => kind === "intake").map(({ id }) => id)));
}

export class CreateScheduleCommand extends Command.Service<CreateScheduleCommand>()(
  "workbench/CreateSchedule",
  {
    args: cp.schedules.createSchedule.input.fields,
    success: cp.schedules.createSchedule.output,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer((schedule) => api.ask(cp.schedules.createSchedule, schedule));
}

export class UpdateScheduleCommand extends Command.Service<UpdateScheduleCommand>()(
  "workbench/UpdateSchedule",
  {
    args: cp.schedules.updateSchedule.input.fields,
    success: cp.schedules.updateSchedule.output,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer((changes) => api.ask(cp.schedules.updateSchedule, changes));
}

export class TriggerScheduleCommand extends Command.Service<TriggerScheduleCommand>()(
  "workbench/TriggerSchedule",
  {
    args: cp.schedules.triggerSchedule.input.fields,
    success: cp.schedules.triggerSchedule.output,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, WorkflowsTag, QueueTag, DashboardTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer((schedule) => api.ask(cp.schedules.triggerSchedule, schedule));
}

export class DeleteScheduleCommand extends Command.Service<DeleteScheduleCommand>()(
  "workbench/DeleteSchedule",
  {
    args: cp.schedules.deleteSchedule.input.fields,
    success: cp.schedules.deleteSchedule.output,
    error: WorkbenchApiError,
    invalidates: () => [SchedulesTag, EventsTag],
  },
) {
  static readonly layer = this.toLayer((schedule) => api.ask(cp.schedules.deleteSchedule, schedule));
}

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

export const SchedulesQueriesLayer = Layer.mergeAll(
  SchedulesQuery.layer,
  IntakeQueuesQuery.layer,
  CreateScheduleCommand.layer,
  UpdateScheduleCommand.layer,
  TriggerScheduleCommand.layer,
  DeleteScheduleCommand.layer,
  WebhooksListQuery.layer,
  CreateWebhookCommand.layer,
  ToggleWebhookCommand.layer,
  DeleteWebhookCommand.layer,
  TestWebhookCommand.layer,
);
