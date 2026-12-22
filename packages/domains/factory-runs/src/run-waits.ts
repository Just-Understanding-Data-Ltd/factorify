/**
 * Answering what a typed workflow waits for. An answer is saved in the journal whatever the run is
 * doing, and wakes the run only when it was put down for that wait, so an answer that comes while a
 * worker still holds the run is never lost. Every function joins the caller's transaction.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import type { EntryOutcome } from "@tx-agent-kit/sdk/protocol";
import type { WorkflowSignal } from "./durable-workflow";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { asEntryRow, findEntry, finishEntry, type RunEntryRow } from "./run-entries";
import { wakeForAnswer } from "./run-state-machine";
import { workflowJournal, workflowSignals } from "./schema";

/** Save a wait's answer and wake the run if it was put down for it. Returns the events recorded. */
export const answerWait = (
  db: ControlPlaneSqlite,
  row: RunEntryRow,
  answer: { readonly outcome: EntryOutcome; readonly actor: string; readonly reason: string; readonly at: string },
): ReadonlyArray<FactoryEventEnvelope> => {
  if (!finishEntry(db, row, answer) || row.awaited !== 1) return [];
  return wakeForAnswer(db, { runId: row.run_id, actor: answer.actor, reason: answer.reason, at: answer.at });
};

/** Finish a timer that is due. True when it was. */
export const finishDueTimer = (db: ControlPlaneSqlite, row: RunEntryRow, at: string): boolean =>
  row.wake_at !== null && row.wake_at <= at && finishEntry(db, row, { outcome: { ok: true, value: null }, at });

/** The timers of typed workflows that are due at `now`. */
export const dueTimers = (db: ControlPlaneSqlite, now: string): ReadonlyArray<RunEntryRow> =>
  db
    .select()
    .from(workflowJournal)
    .where(and(eq(workflowJournal.status, "sleeping"), lte(workflowJournal.wake_at, now), eq(workflowJournal.kind, "timer")))
    .all()
    .flatMap((row) => asEntryRow(row) ?? []);

const decodePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

const signalOutcome = (payloadJson: string): EntryOutcome => ({
  ok: true,
  value: Option.getOrElse(decodePayload(payloadJson), () => null),
});

const consume = (db: ControlPlaneSqlite, signalId: string, at: string): void => {
  db.update(workflowSignals).set({ status: "consumed", consumed_at: at }).where(eq(workflowSignals.id, signalId)).run();
};

/** Answer a signal wait with the oldest signal of its name that nobody has taken. False when there is none. */
export const takeBufferedSignal = (db: ControlPlaneSqlite, row: RunEntryRow, at: string): boolean => {
  const sent = db
    .select()
    .from(workflowSignals)
    .where(and(eq(workflowSignals.run_id, row.run_id), eq(workflowSignals.signal_name, row.activity_name), eq(workflowSignals.status, "delivered")))
    .orderBy(asc(workflowSignals.created_at), asc(sql`rowid`))
    .limit(1)
    .get();
  if (!sent || !finishEntry(db, row, { outcome: signalOutcome(sent.payload_json), at })) return false;
  consume(db, sent.id, at);
  return true;
};

/** Show that a run waits for a signal, as an awaited signal of a stage does, so an operator sees what to send. */
export const registerSignalWaiter = (db: ControlPlaneSqlite, row: RunEntryRow, at: string): void => {
  const id = `sig_${randomUUID().slice(0, 12)}`;
  db.insert(workflowSignals)
    .values({
      id,
      run_id: row.run_id,
      stage_id: row.activity_name,
      signal_name: row.activity_name,
      deferred_token: `signal:${row.run_id}:${row.activity_name}:${id}`,
      status: "waiting",
      sender: "workflow",
      created_at: at,
    })
    .run();
};

/** Hand a signal that was just delivered to the workflow entry that waits for it, or undefined when none does. */
export const answerWithSignal = (
  db: ControlPlaneSqlite,
  signal: WorkflowSignal,
  at: string,
): { readonly signal: WorkflowSignal; readonly events: ReadonlyArray<FactoryEventEnvelope> } | undefined => {
  const row = findEntry(db, signal.run_id, signal.signal_name);
  if (!row || row.kind !== "signal" || row.finished_seq !== null) return undefined;
  consume(db, signal.id, at);
  return {
    signal: { ...signal, status: "consumed", consumed_at: at },
    events: answerWait(db, row, { outcome: signalOutcome(signal.payload_json), actor: signal.sender, reason: "signal_received", at }),
  };
};
