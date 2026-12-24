/**
 * Answering what a typed workflow waits for. An answer is saved in the journal whatever the run is
 * doing, and wakes the run only when it was put down for that wait, so an answer that comes while a
 * worker still holds the run is never lost. Every function joins the caller's transaction.
 */
import { and, eq, exists, isNull, lte, ne, notInArray } from "drizzle-orm";
import { Option } from "effect";
import { type ControlPlaneSqlite, decodeJson } from "@factorify/runtime";
import { type EntryOutcome, whyItDoesNotFit } from "@factorify/sdk/protocol";
import type { WorkflowSignal } from "./durable-workflow";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { asEntryRow, entryWait, findEntry, finishEntry, liveEntries, type RunEntryRow } from "./run-entries";
import { consumeSignal, insertSignal, oldestSignal, refuseSignal } from "./run-scope";
import { wakeForAnswer } from "./run-state-machine";
import { TERMINAL_RUN_STATUSES } from "./run-status";
import { factoryRuns, workflowJournal, workflowSignals } from "./schema";

/** Save a wait's answer and wake the run if it was put down for it. Returns the events recorded. */
export const answerWait = (
  db: ControlPlaneSqlite,
  row: RunEntryRow,
  answer: { readonly outcome: EntryOutcome; readonly actor: string; readonly reason: string; readonly at: string },
): ReadonlyArray<FactoryEventEnvelope> => {
  if (!finishEntry(db, row, answer) || row.awaited !== 1) return [];
  return wakeForAnswer(db, { runId: row.run_id, actor: answer.actor, reason: answer.reason, at: answer.at });
};

/** The runs of a factory with a review open that nobody has answered, held for it or not yet, the oldest run first. */
export const runsWithOpenReview = (db: ControlPlaneSqlite, factoryId: string): ReadonlyArray<string> =>
  db
    .select({ id: factoryRuns.id })
    .from(factoryRuns)
    .where(
      and(
        eq(factoryRuns.factory_id, factoryId),
        notInArray(factoryRuns.status, [...TERMINAL_RUN_STATUSES]),
        exists(
          db
            .select({ id: workflowJournal.id })
            .from(workflowJournal)
            .where(and(eq(workflowJournal.run_id, factoryRuns.id), eq(workflowJournal.kind, "review"), isNull(workflowJournal.finished_seq), ne(workflowJournal.status, "invalidated"))),
        ),
      ),
    )
    .orderBy(factoryRuns.created_at, factoryRuns.id)
    .all()
    .map(({ id }) => id);

/** The timers of typed workflows that are due at `now`, or those of one run, in the order they came due. */
const dueTimers = (db: ControlPlaneSqlite, now: string, runId?: string): ReadonlyArray<RunEntryRow> =>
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

/**
 * Finish the timers that are due, of one run or of all, and wake the runs that were put down for one. Returns what
 * was recorded for each timer.
 */
export const ringDueTimers = (db: ControlPlaneSqlite, at: string, runId?: string): ReadonlyArray<ReadonlyArray<FactoryEventEnvelope>> =>
  dueTimers(db, at, runId).map((timer) => answerWait(db, timer, { outcome: { ok: true, value: null }, actor: "clock", reason: "timer_due", at }));

/** Let the timers that a run sleeps on ring now, before their time, and wake it. Returns the events recorded. */
export const wakeEarly = (db: ControlPlaneSqlite, runId: string, by: { readonly actor: string; readonly reason: string; readonly at: string }): ReadonlyArray<FactoryEventEnvelope> =>
  liveEntries(db, runId)
    .filter(({ kind, finished_seq }) => kind === "timer" && finished_seq === null)
    .flatMap((timer) => answerWait(db, timer, { outcome: { ok: true, value: null }, ...by }));

const valueOf = (payloadJson: string) => Option.getOrElse(decodeJson(payloadJson), () => null);
const signalOutcome = (payloadJson: string): EntryOutcome => ({ ok: true, value: valueOf(payloadJson) });

/** The entry of a workflow that waits for a signal of this name, if one does. */
export const openSignalWait = (db: ControlPlaneSqlite, runId: string, signalName: string): RunEntryRow | undefined => {
  const row = findEntry(db, runId, signalName);
  return row?.kind === "signal" && row.finished_seq === null ? row : undefined;
};

/** Why a signal's payload does not fit what its wait accepts, or undefined when it does. */
export const misfit = (row: RunEntryRow, payloadJson: string): string | undefined => {
  const wait = entryWait(row);
  return wait?.kind === "signal" && wait.accepts ? whyItDoesNotFit(wait.accepts, valueOf(payloadJson)) : undefined;
};

/**
 * Answer a signal wait with the oldest signal of its name that nobody has taken and that fits. Those before
 * it that do not fit are set aside. Returns whether there was one, and the events recorded.
 */
export const takeBufferedSignal = (
  db: ControlPlaneSqlite,
  row: RunEntryRow,
  at: string,
): { readonly taken: boolean; readonly events: ReadonlyArray<FactoryEventEnvelope> } => {
  const events: Array<FactoryEventEnvelope> = [];
  while (true) {
    const sent = oldestSignal(db, row.run_id, eq(workflowSignals.signal_name, row.activity_name), "delivered");
    if (!sent) return { taken: false, events };
    const why = misfit(row, sent.payload_json);
    if (why === undefined) {
      const taken = finishEntry(db, row, { outcome: signalOutcome(sent.payload_json), at });
      if (taken) consumeSignal(db, sent.id, at);
      return { taken, events };
    }
    events.push(refuseSignal(db, sent, why, at));
  }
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

/** Hand a signal that was just delivered to the workflow entry that waits for it. */
export const answerWithSignal = (
  db: ControlPlaneSqlite,
  row: RunEntryRow,
  signal: WorkflowSignal,
  at: string,
): { readonly signal: WorkflowSignal; readonly events: ReadonlyArray<FactoryEventEnvelope> } => {
  consumeSignal(db, signal.id, at);
  return {
    signal: { ...signal, status: "consumed", consumed_at: at },
    events: answerWait(db, row, { outcome: signalOutcome(signal.payload_json), actor: signal.sender, reason: "signal_received", at }),
  };
};
