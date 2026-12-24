/**
 * What people are told of, in one list: raised with a dedupe key so a repeating condition (the same andon signature on
 * a queue) raises one alert per cooldown, listed for the workbench and acknowledged by an operator. Some wait for a
 * person to do something, and the others only tell them.
 */
import { and, asc, desc, eq, gt, lte, sql } from "drizzle-orm";
import type { Effect } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, inTransaction, newId } from "@factorify/runtime";
import type { Alert } from "./api";
import { alerts } from "./schema";

interface AlertRaise {
  readonly dedupeKey: string;
  readonly kind: string;
  readonly severity: string;
  readonly title: string;
  readonly detail: string;
  readonly fromAddress: string;
  /** An alert with the same key raised within this many minutes suppresses this one. */
  readonly cooldownMinutes: number;
  readonly factoryId?: string | undefined;
  readonly runId?: string | undefined;
  /** False for one that asks nothing of a person. */
  readonly needsYou?: boolean;
}

const MOST_ALERTS = 100;

/** Whether an alert was raised, and its id: null when one with the same dedupe key held it back. */
interface RaisedAlert {
  readonly inserted: boolean;
  readonly id: string | null;
}

/** Raise an alert in the caller's transaction, unless one with the same dedupe key was raised within the cooldown. */
export const raiseAlert = (db: ControlPlaneSqlite, params: AlertRaise): RaisedAlert => {
  const now = new Date();
  const cutoff = new Date(now.getTime() - params.cooldownMinutes * 60_000).toISOString();
  const recent = db
    .select({ id: alerts.id })
    .from(alerts)
    // One dated later than now was dated by a clock that was ahead, and would silence the others until then.
    .where(and(eq(alerts.dedupe_key, params.dedupeKey), gt(alerts.created_at, cutoff), lte(alerts.created_at, now.toISOString())))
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
      created_at: now.toISOString(),
      factory_id: params.factoryId ?? null,
      run_id: params.runId ?? null,
      needs_you: params.needsYou === false ? 0 : 1,
    })
    .run();
  return { inserted: true, id };
};

/** The alerts service on the control-plane database. */
export const makeAlerts = (db: ControlPlaneSqlite) => ({
  /** 100 alerts, of one factory if it is named: those that still wait for a person first, and otherwise the newest first. */
  list: ({ factoryId }: { readonly factoryId?: string | undefined } = {}): Effect.Effect<ReadonlyArray<Alert>, ControlPlaneError> =>
    attempt("all", () =>
      db
        .select()
        .from(alerts)
        .where(factoryId === undefined ? undefined : eq(alerts.factory_id, factoryId))
        .orderBy(asc(sql`${alerts.acknowledged} = 1 OR ${alerts.needs_you} = 0`), desc(alerts.created_at))
        .limit(MOST_ALERTS)
        .all(),
    ),

  /** How many alerts still wait for a person, as `waitsForYou` says of one. The list of them stops at 100. */
  countWaiting: (): Effect.Effect<number, ControlPlaneError> =>
    attempt("get", () => db.$count(alerts, and(eq(alerts.acknowledged, 0), eq(alerts.needs_you, 1))).sync()),

  /** Mark an alert acknowledged. False when no alert has the id. */
  acknowledge: (id: string): Effect.Effect<boolean, ControlPlaneError> =>
    attempt("run", () => Number(db.update(alerts).set({ acknowledged: 1 }).where(eq(alerts.id, id)).run().changes) > 0),

  /** Mark every open alert acknowledged, and answer how many there were. */
  acknowledgeAll: (): Effect.Effect<number, ControlPlaneError> =>
    attempt("run", () => Number(db.update(alerts).set({ acknowledged: 1 }).where(eq(alerts.acknowledged, 0)).run().changes)),

  /** Mark the open alerts of one kind about a factory acknowledged, once what they ask for is done. Answers how many there were. */
  settle: ({ factoryId, kind }: { readonly factoryId: string; readonly kind: string }): Effect.Effect<number, ControlPlaneError> =>
    attempt("run", () =>
      Number(db.update(alerts).set({ acknowledged: 1 }).where(and(eq(alerts.acknowledged, 0), eq(alerts.factory_id, factoryId), eq(alerts.kind, kind))).run().changes),
    ),

  /** `raiseAlert` in a transaction of its own. */
  raiseDeduped: (params: AlertRaise): Effect.Effect<RaisedAlert, ControlPlaneError> =>
    inTransaction(db, (tx) => raiseAlert(tx, params)),
});

export type Alerts = ReturnType<typeof makeAlerts>;
