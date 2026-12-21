// Test-only row builders backed by @tx-agent-kit/testing.
import { makeTableFactory } from "@tx-agent-kit/testing";
import { auditLog, notifications } from "./schema";
import { alerts } from "./schema.control-plane";

export const auditLogFactory = makeTableFactory(auditLog, {
  required: ["tenantId", "actorId", "resourceId"],
});

export const notificationsFactory = makeTableFactory(notifications, {
  required: ["tenantId", "userId"],
});

export const alertsFactory = makeTableFactory(alerts);

export const createAuditLogFactory = auditLogFactory.buildInsert;
export const createNotificationsFactory = notificationsFactory.buildInsert;
export const createAlertsFactory = alertsFactory.buildInsert;

export const testFactories = {
  audit_log: createAuditLogFactory,
  notifications: createNotificationsFactory,
  alerts: createAlertsFactory,
};
