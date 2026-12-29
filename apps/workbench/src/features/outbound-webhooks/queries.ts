import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer, Redacted, Schema } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { asking, untilGone } from "@wb/lib/queries";
import { AuditTag, OutboundWebhooksTag } from "@wb/lib/tags";

const { createOutboundWebhook, deleteOutboundWebhook, listOutboundWebhookDeliveries, listOutboundWebhooks, pingOutboundWebhook, rotateOutboundWebhookSecret, updateOutboundWebhook } =
  cp.outboundWebhooks;

export const OutboundWebhookSchema = listOutboundWebhooks.output.fields.webhooks.value;

/**
 * A webhook with the signing secret that only this answer tells. The secret is kept redacted from the moment it
 * arrives, so that nothing writes it down: neither the history of the browser, which keeps what a page held, nor a log.
 */
export const WithSecretSchema = Schema.Struct({ webhook: OutboundWebhookSchema, secret: Schema.Redacted(Schema.String) });
export type WithSecret = typeof WithSecretSchema.Type;

const withSecret = ({ webhook, signingSecretOnce }: (typeof createOutboundWebhook.output)["Type"]): WithSecret => ({ webhook, secret: Redacted.make(signingSecretOnce) });

/** As many of a webhook's deliveries as are read: the newest. */
const DELIVERIES_READ = "100";

/** How soon the list is read again while something waits to be sent. Nothing tells the page when a delivery got through. */
const WHILE_SENDING = "10 seconds";

export class OutboundWebhooksQuery extends Query.Service<OutboundWebhooksQuery>()("workbench/OutboundWebhooks", {
  args: {},
  success: listOutboundWebhooks.output.fields.webhooks,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  refetchInterval: (result) => (result._tag === "Success" && result.value.some(({ enabled, pendingDeliveries }) => enabled && pendingDeliveries > 0) ? WHILE_SENDING : undefined),
  tags: [OutboundWebhooksTag],
}) {
  static readonly layer = this.toLayer(() => Effect.map(api.ask(listOutboundWebhooks, {}), ({ webhooks }) => webhooks));
}

/** What one webhook was sent or is to be sent, the newest first. */
export class OutboundDeliveriesQuery extends Query.Service<OutboundDeliveriesQuery>()("workbench/OutboundDeliveries", {
  args: { webhookId: Schema.String },
  success: listOutboundWebhookDeliveries.output.fields.deliveries,
  error: WorkbenchApiError,
  staleTime: "5 seconds",
  refetchInterval: (result) => (result._tag === "Success" && result.value.some(({ status }) => status === "pending") ? WHILE_SENDING : undefined),
  tags: [OutboundWebhooksTag],
}) {
  static readonly layer = this.toLayer(({ webhookId }) => Effect.map(api.ask(listOutboundWebhookDeliveries, { webhookId, limit: DELIVERIES_READ }), ({ deliveries }) => deliveries));
}

export class CreateOutboundWebhookCommand extends Command.Service<CreateOutboundWebhookCommand>()("workbench/CreateOutboundWebhook", {
  args: createOutboundWebhook.input.fields,
  success: WithSecretSchema,
  error: WorkbenchApiError,
  invalidates: () => [OutboundWebhooksTag, AuditTag],
}) {
  static readonly layer = this.toLayer((webhook) => Effect.map(api.ask(createOutboundWebhook, webhook), withSecret));
}

export class UpdateOutboundWebhookCommand extends Command.Service<UpdateOutboundWebhookCommand>()("workbench/UpdateOutboundWebhook", asking(updateOutboundWebhook, [OutboundWebhooksTag, AuditTag])) {
  static readonly layer = this.toLayer((changes) => api.ask(updateOutboundWebhook, changes));
}

export class DeleteOutboundWebhookCommand extends Command.Service<DeleteOutboundWebhookCommand>()("workbench/DeleteOutboundWebhook", asking(deleteOutboundWebhook, [OutboundWebhooksTag, AuditTag])) {
  static readonly layer = this.toLayer((webhook) => untilGone(api.ask(deleteOutboundWebhook, webhook), { ok: true }));
}

export class RotateOutboundSecretCommand extends Command.Service<RotateOutboundSecretCommand>()("workbench/RotateOutboundSecret", {
  args: rotateOutboundWebhookSecret.input.fields,
  success: WithSecretSchema,
  error: WorkbenchApiError,
  invalidates: () => [OutboundWebhooksTag, AuditTag],
}) {
  static readonly layer = this.toLayer((webhook) => Effect.map(api.ask(rotateOutboundWebhookSecret, webhook), withSecret));
}

export class PingOutboundWebhookCommand extends Command.Service<PingOutboundWebhookCommand>()("workbench/PingOutboundWebhook", asking(pingOutboundWebhook, [OutboundWebhooksTag])) {
  static readonly layer = this.toLayer((webhook) => api.ask(pingOutboundWebhook, webhook));
}

export const OutboundWebhooksQueriesLayer = Layer.mergeAll(
  OutboundWebhooksQuery.layer,
  OutboundDeliveriesQuery.layer,
  CreateOutboundWebhookCommand.layer,
  UpdateOutboundWebhookCommand.layer,
  DeleteOutboundWebhookCommand.layer,
  RotateOutboundSecretCommand.layer,
  PingOutboundWebhookCommand.layer,
);
