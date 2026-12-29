import { rowBuilder } from "@factorify/testing";
import { alerts, auditLog, outboundWebhookCursor, outboundWebhookDeliveries, outboundWebhooks } from "./schema";

export const createAlertsFactory = rowBuilder(alerts);
export const createAuditLogFactory = rowBuilder(auditLog);
export const createOutboundWebhooksFactory = rowBuilder(outboundWebhooks);
export const createOutboundWebhookDeliveriesFactory = rowBuilder(outboundWebhookDeliveries);
export const createOutboundWebhookCursorFactory = rowBuilder(outboundWebhookCursor);

/** What a receiver does with a delivery of an outbound webhook, for the tests of an app, which reach no domain otherwise. */
export { verifyDelivery } from "./webhook-signature";
