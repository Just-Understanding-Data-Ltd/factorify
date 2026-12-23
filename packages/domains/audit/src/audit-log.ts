/** The log of what operators did. Entries are only ever added: triggers in the database refuse any change. */
import { desc, sql } from "drizzle-orm";
import type { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, newId } from "@factorify/runtime";
import { auditLog } from "./schema";

export type AuditLogRow = typeof auditLog.$inferSelect;

export interface AuditEntry {
  readonly actor: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly detail?: object;
}

export const makeAuditLog = (db: ControlPlaneSqlite) => ({
  record: ({ actor, action, resourceType, resourceId, detail = {} }: AuditEntry): Effect.Effect<void, ControlPlaneError> =>
    attempt("run", () => {
      db.insert(auditLog)
        .values({
          id: newId("aud"),
          actor,
          action,
          resource_type: resourceType,
          resource_id: resourceId,
          detail_json: JSON.stringify(detail),
          created_at: new Date().toISOString(),
        })
        .run();
    }),

  /** The entries older than `after`, newest first: one more than `limit` when there are more, which says so. */
  page: ({ after, limit }: {
    readonly after?: { readonly createdAt: string; readonly id: string } | undefined;
    readonly limit: number;
  }): Effect.Effect<ReadonlyArray<AuditLogRow>, ControlPlaneError> =>
    attempt("all", () =>
      db
        .select()
        .from(auditLog)
        .where(after && sql`(${auditLog.created_at}, ${auditLog.id}) < (${after.createdAt}, ${after.id})`)
        .orderBy(desc(auditLog.created_at), desc(auditLog.id))
        .limit(limit + 1)
        .all(),
    ),
});

export type AuditLog = ReturnType<typeof makeAuditLog>;
