import { getTableColumns, getTableName } from "drizzle-orm";
import type { Table } from "drizzle-orm";

export const checkTenantColumns = (
  ownership: Readonly<Record<string, Readonly<Record<string, Table>>>>,
): string[] =>
  Object.entries(ownership).flatMap(([owner, tables]) =>
    Object.values(tables).flatMap((table) => {
      const columns = getTableColumns(table);
      const tenantId = columns.tenantId;
      if (!tenantId) {
        return [`${owner}.${getTableName(table)}: tenantId is missing`];
      }
      if (tenantId.notNull !== true) {
        return [`${owner}.${getTableName(table)}: tenantId must be NOT NULL`];
      }
      return [];
    }),
  );

/**
 * Control-plane tables use their column names as keys, so the tenant column is found by its SQL
 * name, tenant_id. A table may lack it only while it is listed as awaiting its migration, and the
 * list only shrinks: an entry whose table already has the column, or that names no registered
 * table, is a failure.
 */
export const checkControlPlaneTenantColumns = (
  ownership: Readonly<Record<string, Readonly<Record<string, Table>>>>,
  awaitingTenantId: ReadonlyArray<string>,
): string[] => {
  const awaiting = new Set(awaitingTenantId);
  const registered = new Set<string>();
  const failures = Object.entries(ownership).flatMap(([owner, tables]) =>
    Object.values(tables).flatMap((table) => {
      const name = getTableName(table);
      registered.add(name);
      const tenantId = Object.values(getTableColumns(table)).find((column) => column.name === "tenant_id");
      if (awaiting.has(name)) {
        return tenantId ? [`${owner}.${name}: has tenant_id; remove it from the awaiting list`] : [];
      }
      if (!tenantId) return [`${owner}.${name}: tenant_id is missing`];
      if (tenantId.notNull !== true) return [`${owner}.${name}: tenant_id must be NOT NULL`];
      return [];
    }),
  );
  for (const name of awaiting)
    if (!registered.has(name)) failures.push(`${name}: awaiting tenant_id but not a registered control-plane table`);
  return failures;
};
