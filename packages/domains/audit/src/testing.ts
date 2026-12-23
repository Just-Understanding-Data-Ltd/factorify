import { rowBuilder } from "@factorify/testing";
import { alerts, auditLog } from "./schema";

export const createAlertsFactory = rowBuilder(alerts);
export const createAuditLogFactory = rowBuilder(auditLog);
