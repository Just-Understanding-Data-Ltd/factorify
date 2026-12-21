/**
 * Operator alerts on the control-plane SQLite database: raised with a dedupe key so a repeating
 * condition (the same andon signature on a queue) raises one alert per cooldown, listed for the
 * workbench and acknowledged by an operator.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, gt } from "drizzle-orm";
import { Data, Effect } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { alerts } from "./schema.control-plane";

export type Alert = typeof alerts.$inferSelect;

export interface AlertRaise {
  readonly dedupeKey: string;
  readonly kind: string;
  readonly severity: string;
  readonly title: string;
  readonly detail: string;
  readonly fromAddress: string;
  /** An alert with the same key raised within this many minutes suppresses this one. */
  readonly cooldownMinutes: number;
}

export class AlertsError extends Data.TaggedError("AlertsError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

/** The most recent alerts listed. */
const RECENT_ALERT_LIMIT = 100;

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, AlertsError> =>
  Effect.try({
    try: body,
    catch: (err) => new AlertsError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/** The alerts service on the control-plane database. */
export const makeAlerts = (db: ControlPlaneSqlite) => ({
  /** The 100 most recent alerts, newest first. */
  list: (): Effect.Effect<ReadonlyArray<Alert>, AlertsError> =>
    attempt("all", () => db.select().from(alerts).orderBy(desc(alerts.created_at)).limit(RECENT_ALERT_LIMIT).all()),

  /** Mark an alert acknowledged. False when no alert has the id. */
  acknowledge: (id: string): Effect.Effect<boolean, AlertsError> =>
    attempt("run", () => Number(db.update(alerts).set({ acknowledged: 1 }).where(eq(alerts.id, id)).run().changes) > 0),

  /**
   * Raise an alert unless one with the same dedupe key was raised within the cooldown. The id is
   * null when it was suppressed.
   */
  raiseDeduped: (
    params: AlertRaise,
  ): Effect.Effect<{ readonly inserted: boolean; readonly id: string | null }, AlertsError> =>
    attempt("tx", () =>
      db.transaction(
        (tx) => {
          const cutoff = new Date(Date.now() - params.cooldownMinutes * 60_000).toISOString();
          const recent = tx
            .select({ id: alerts.id })
            .from(alerts)
            .where(and(eq(alerts.dedupe_key, params.dedupeKey), gt(alerts.created_at, cutoff)))
            .limit(1)
            .get();
          if (recent) return { inserted: false, id: null };
          const id = `alt_${randomUUID().slice(0, 12)}`;
          tx.insert(alerts)
            .values({
              id,
              dedupe_key: params.dedupeKey,
              kind: params.kind,
              severity: params.severity,
              title: params.title,
              detail: params.detail,
              from_address: params.fromAddress,
              acknowledged: 0,
              created_at: new Date().toISOString(),
            })
            .run();
          return { inserted: true, id };
        },
        { behavior: "immediate" },
      ),
    ),
});

export type Alerts = ReturnType<typeof makeAlerts>;
