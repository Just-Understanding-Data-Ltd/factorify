/**
 * Operator alerts on the control-plane SQLite database: raised with a dedupe key so a repeating
 * condition (the same andon signature on a queue) raises one alert per cooldown, listed for the
 * workbench and acknowledged by an operator.
 */
import { and, asc, desc, eq, gt } from "drizzle-orm";
import type { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, inTransaction, newId } from "@factorify/runtime";
import type { Alert } from "./api";
import { alerts } from "./schema";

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

const MOST_ALERTS = 100;

/** Whether an alert was raised, and its id: null when one with the same dedupe key held it back. */
export interface RaisedAlert {
  readonly inserted: boolean;
  readonly id: string | null;
}

/** Raise an alert in the caller's transaction, unless one with the same dedupe key was raised within the cooldown. */
export const raiseAlert = (db: ControlPlaneSqlite, params: AlertRaise): RaisedAlert => {
  const cutoff = new Date(Date.now() - params.cooldownMinutes * 60_000).toISOString();
  const recent = db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.dedupe_key, params.dedupeKey), gt(alerts.created_at, cutoff)))
    .limit(1)
    .get();
  if (recent) return { inserted: false, id: null };
  const id = newId("alt");
  db.insert(alerts)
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
};

/** The alerts service on the control-plane database. */
export const makeAlerts = (db: ControlPlaneSqlite) => ({
  /** 100 alerts: the open ones first, and the newest of each kind first. */
  list: (): Effect.Effect<ReadonlyArray<Alert>, ControlPlaneError> =>
    attempt("all", () => db.select().from(alerts).orderBy(asc(alerts.acknowledged), desc(alerts.created_at)).limit(MOST_ALERTS).all()),

  /** Mark an alert acknowledged. False when no alert has the id. */
  acknowledge: (id: string): Effect.Effect<boolean, ControlPlaneError> =>
    attempt("run", () => Number(db.update(alerts).set({ acknowledged: 1 }).where(eq(alerts.id, id)).run().changes) > 0),

  /** `raiseAlert` in a transaction of its own. */
  raiseDeduped: (params: AlertRaise): Effect.Effect<RaisedAlert, ControlPlaneError> =>
    inTransaction(db, (tx) => raiseAlert(tx, params)),
});

export type Alerts = ReturnType<typeof makeAlerts>;
