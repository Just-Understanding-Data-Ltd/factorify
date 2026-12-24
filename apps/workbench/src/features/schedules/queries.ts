import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { asking } from "@wb/lib/queries";
import { DashboardTag, EventsTag, QueueTag, SchedulesTag, WebhooksTag, WorkflowsTag } from "@wb/lib/tags";

/** Deletes one. It is as gone when somebody else has deleted it meanwhile. */
const untilGone = <A>(deletion: Effect.Effect<A, WorkbenchApiError>, gone: A) => Effect.catchIf(deletion, ({ status }) => status === 404, () => Effect.succeed(gone));

export class SchedulesQuery extends Query.Service<SchedulesQuery>()("workbench/Schedules", {
  success: cp.schedules.listSchedules.output,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [SchedulesTag],
}) {
  static readonly layer = this.toLayer(() => api.ask(cp.schedules.listSchedules, {}));
}

export class CreateScheduleCommand extends Command.Service<CreateScheduleCommand>()("workbench/CreateSchedule", asking(cp.schedules.createSchedule, [SchedulesTag, EventsTag])) {
  static readonly layer = this.toLayer((schedule) => api.ask(cp.schedules.createSchedule, schedule));
}

export class UpdateScheduleCommand extends Command.Service<UpdateScheduleCommand>()("workbench/UpdateSchedule", asking(cp.schedules.updateSchedule, [SchedulesTag, EventsTag])) {
  static readonly layer = this.toLayer((changes) => api.ask(cp.schedules.updateSchedule, changes));
}

export class TriggerScheduleCommand extends Command.Service<TriggerScheduleCommand>()("workbench/TriggerSchedule", asking(cp.schedules.triggerSchedule, [SchedulesTag, WorkflowsTag, QueueTag, DashboardTag, EventsTag])) {
  static readonly layer = this.toLayer((schedule) => api.ask(cp.schedules.triggerSchedule, schedule));
}

export class DeleteScheduleCommand extends Command.Service<DeleteScheduleCommand>()("workbench/DeleteSchedule", asking(cp.schedules.deleteSchedule, [SchedulesTag, EventsTag])) {
  static readonly layer = this.toLayer((schedule) => untilGone(api.ask(cp.schedules.deleteSchedule, schedule), { ok: true, deleted: true, scheduleId: schedule.scheduleId }));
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

/** The last calls of one webhook. */
export class WebhookCallsQuery extends Query.Service<WebhookCallsQuery>()("workbench/WebhookCalls", {
  args: cp.webhooks.listWebhookDeliveries.input.fields,
  success: cp.webhooks.listWebhookDeliveries.output.fields.deliveries,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [WebhooksTag],
}) {
  static readonly layer = this.toLayer((trigger) => Effect.map(api.ask(cp.webhooks.listWebhookDeliveries, trigger), ({ deliveries }) => deliveries));
}

export class CreateWebhookCommand extends Command.Service<CreateWebhookCommand>()("workbench/CreateWebhook", asking(cp.webhooks.createWebhook, [WebhooksTag])) {
  static readonly layer = this.toLayer((webhook) => api.ask(cp.webhooks.createWebhook, webhook));
}

export class UpdateWebhookCommand extends Command.Service<UpdateWebhookCommand>()("workbench/UpdateWebhook", asking(cp.webhooks.updateWebhook, [WebhooksTag])) {
  static readonly layer = this.toLayer((changes) => api.ask(cp.webhooks.updateWebhook, changes));
}

export class DeleteWebhookCommand extends Command.Service<DeleteWebhookCommand>()("workbench/DeleteWebhook", asking(cp.webhooks.deleteWebhook, [WebhooksTag])) {
  static readonly layer = this.toLayer((trigger) => untilGone(api.ask(cp.webhooks.deleteWebhook, trigger), { ok: true }));
}

export class TestWebhookCommand extends Command.Service<TestWebhookCommand>()("workbench/TestWebhook", asking(cp.webhooks.testWebhook, [WebhooksTag, WorkflowsTag, DashboardTag])) {
  static readonly layer = this.toLayer((call) => api.ask(cp.webhooks.testWebhook, call));
}

export const SchedulesQueriesLayer = Layer.mergeAll(
  SchedulesQuery.layer,
  CreateScheduleCommand.layer,
  UpdateScheduleCommand.layer,
  TriggerScheduleCommand.layer,
  DeleteScheduleCommand.layer,
  WebhooksListQuery.layer,
  WebhookCallsQuery.layer,
  CreateWebhookCommand.layer,
  UpdateWebhookCommand.layer,
  DeleteWebhookCommand.layer,
  TestWebhookCommand.layer,
);
