import { expect, it } from "vitest";
import { pgTable, text } from "drizzle-orm/pg-core";
import { sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import {
  controlPlaneOwnership,
  controlPlaneTablesAwaitingTenantId,
  controlSchema,
  tenantSchema,
} from "@tx-agent-kit/db";
import { checkControlPlaneTenantColumns, checkTenantColumns } from "./tenant-columns";

const { user } = controlSchema;
const { creditAccounts } = tenantSchema;

it("requires a non-null tenantId column in every registered tenant table", () => {
  expect(checkTenantColumns({ credits: { creditAccounts } })).toEqual([]);
  expect(checkTenantColumns({ credits: { creditAccounts, user } })).toEqual([
    "credits.user: tenantId is missing",
  ]);
});

it("rejects a nullable tenantId column in pg and sqlite tenant tables", () => {
  const nullablePg = pgTable("nullable_pg_items", {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id"),
  });
  const nullableSqlite = sqliteTable("nullable_sqlite_items", {
    id: sqliteText("id").primaryKey(),
    tenantId: sqliteText("tenant_id"),
  });
  const nonNullPg = pgTable("valid_pg_items", {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
  });

  expect(
    checkTenantColumns({
      demo: { nullablePg, nullableSqlite, nonNullPg },
    }),
  ).toEqual([
    "demo.nullable_pg_items: tenantId must be NOT NULL",
    "demo.nullable_sqlite_items: tenantId must be NOT NULL",
  ]);
});

it("requires tenant_id in control-plane tables unless awaiting it, and keeps the awaiting list shrinking", () => {
  const withTenant = sqliteTable("cp_with_tenant", {
    id: sqliteText("id").primaryKey(),
    tenant_id: sqliteText("tenant_id").notNull(),
  });
  const nullableTenant = sqliteTable("cp_nullable_tenant", {
    id: sqliteText("id").primaryKey(),
    tenant_id: sqliteText("tenant_id"),
  });
  const withoutTenant = sqliteTable("cp_without_tenant", { id: sqliteText("id").primaryKey() });

  expect(checkControlPlaneTenantColumns({ demo: { withTenant } }, [])).toEqual([]);
  expect(checkControlPlaneTenantColumns({ demo: { withoutTenant } }, ["cp_without_tenant"])).toEqual([]);
  expect(checkControlPlaneTenantColumns({ demo: { withoutTenant, nullableTenant } }, [])).toEqual([
    "demo.cp_without_tenant: tenant_id is missing",
    "demo.cp_nullable_tenant: tenant_id must be NOT NULL",
  ]);
  expect(checkControlPlaneTenantColumns({ demo: { withTenant } }, ["cp_with_tenant", "cp_gone"])).toEqual([
    "demo.cp_with_tenant: has tenant_id; remove it from the awaiting list",
    "cp_gone: awaiting tenant_id but not a registered control-plane table",
  ]);
});

it("lists only registered control-plane tables that still lack tenant_id", () => {
  expect(checkControlPlaneTenantColumns(controlPlaneOwnership, controlPlaneTablesAwaitingTenantId)).toEqual([]);
});
