import { sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database (node:sqlite on the server), not the edge
 * D1/Postgres databases. The columns match the DDL in
 * packages/application/src/control-plane/db/migrations.ts, which drizzle-parity.test.ts checks.
 */

/** A named token for a person, script or worker. Only the token's hash is kept. */
export const serviceAccounts = sqliteTable("service_accounts", {
  id: text("id").primaryKey(),
  tenant_id: text("tenant_id").notNull().default("default"),
  name: text("name").notNull(),
  role: text("role", { enum: ["operator", "worker"] }).notNull(),
  token_sha256: text("token_sha256").notNull(),
  created_at: text("created_at").notNull(),
  last_used_at: text("last_used_at"),
  revoked_at: text("revoked_at"),
}, (t) => [uniqueIndex("idx_service_accounts_token").on(t.token_sha256)]);

export const controlPlaneTables = { service_accounts: serviceAccounts };
