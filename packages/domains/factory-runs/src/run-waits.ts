/**
 * Answering what a typed workflow waits for. An answer is saved in the journal whatever the run is
 * doing, and wakes the run only when it was put down for that wait, so an answer that comes while a
 * worker still holds the run is never lost. Every function joins the caller's transaction.
 */
import { and, eq, lte } from "drizzle-orm";
import { Option } from "effect";
import { type ControlPlaneSqlite, decodeJson } from "@factorify/runtime";
import type { EntryOutcome } from "@factorify/sdk/protocol";
import type { WorkflowSignal } from "./durable-workflow";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { asEntryRow, findEntry, finishEntry, type RunEntryRow } from "./run-entries";
import { consumeSignal, insertSignal, oldestSignal } from "./run-scope";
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

/** The timers of typed workflows that are due at `now`, or those of one run, in the order they came due. */
export const dueTimers = (db: ControlPlaneSqlite, now: string, runId?: string): ReadonlyArray<RunEntryRow> =>
  db
    .select()
    .from(workflowJournal)
    .where(
      and(
        eq(workflowJournal.status, "sleeping"),
        lte(workflowJournal.wake_at, now),
        eq(workflowJournal.kind, "timer"),
        runId === undefined ? undefined : eq(workflowJournal.run_id, runId),
      ),
    )
    .orderBy(workflowJournal.wake_at, workflowJournal.started_seq)
    .all()
    .flatMap((row) => asEntryRow(row) ?? []);

/** Finish every timer of a run that is due, whichever was asked about, so that the one whose time came first is first. */
export const finishDueTimers = (db: ControlPlaneSqlite, runId: string, at: string): void => {
  for (const timer of dueTimers(db, at, runId)) finishEntry(db, timer, { outcome: { ok: true, value: null }, at });
};

const signalOutcome = (payloadJson: string): EntryOutcome => ({
  ok: true,
  value: Option.getOrElse(decodeJson(payloadJson), () => null),
});

/** Answer a signal wait with the oldest signal of its name that nobody has taken. False when there is none. */
export const takeBufferedSignal = (db: ControlPlaneSqlite, row: RunEntryRow, at: string): boolean => {
  const sent = oldestSignal(db, row.run_id, eq(workflowSignals.signal_name, row.activity_name), "delivered");
  if (!sent || !finishEntry(db, row, { outcome: signalOutcome(sent.payload_json), at })) return false;
  consumeSignal(db, sent.id, at);
  return true;
};

/** Show that a run waits for a signal, so an operator sees what to send. */
export const registerSignalWaiter = (db: ControlPlaneSqlite, row: RunEntryRow, at: string): void => {
  insertSignal(db, {
    run_id: row.run_id,
    stage_id: row.activity_name,
    signal_name: row.activity_name,
    status: "waiting",
    sender: "workflow",
    created_at: at,
  });
};

/** Hand a signal that was just delivered to the workflow entry that waits for it, or undefined when none does. */
export const answerWithSignal = (
  db: ControlPlaneSqlite,
  signal: WorkflowSignal,
  at: string,
): { readonly signal: WorkflowSignal; readonly events: ReadonlyArray<FactoryEventEnvelope> } | undefined => {
  const row = findEntry(db, signal.run_id, signal.signal_name);
  if (!row || row.kind !== "signal" || row.finished_seq !== null) return undefined;
  consumeSignal(db, signal.id, at);
  return {
    signal: { ...signal, status: "consumed", consumed_at: at },
    events: answerWait(db, row, { outcome: signalOutcome(signal.payload_json), actor: signal.sender, reason: "signal_received", at }),
  };
};
