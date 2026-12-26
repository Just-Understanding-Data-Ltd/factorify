/**
 * The journal of a typed workflow: one row per named thing its code did (a step, a review, a timer,
 * a signal, a child run), keyed `step:<runId>:<name>`. A finished entry answers every later replay,
 * so its work never happens twice. Starts and finishes take numbers from one counter per run, which
 * tells what an entry can have depended on: only what finished before it started.
 *
 * These functions write rows only, never a run's status, so the run state machine may use them.
 * Every one joins the caller's transaction.
 */
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, max, ne, or, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { Option, Schema } from "effect";
import { newHexId, type ControlPlaneSqlite } from "@factorify/runtime";
import {
  type AskedAgent,
  AskedAgentSchema,
  type Artifact,
  ArtifactSchema,
  type EntryKind,
  type EntryOutcome,
  EntryOutcomeSchema,
  firstTryOf,
  isNote,
  type JournalSize,
  type RunEntry,
  stepOfEntry,
  type Wait,
  WaitSchema,
  WORKER_LOST,
} from "@factorify/sdk/protocol";
import { workflowJournal, workflowSignals } from "./schema";

type JournalRow = typeof workflowJournal.$inferSelect;
/** A journal row that is a workflow entry: its kind and start are always set. */
export type RunEntryRow = JournalRow & { readonly kind: EntryKind; readonly started_seq: number };

/** What of an entry tells where its run may go back to. */
export type PlacedEntry = Pick<RunEntryRow, "activity_name" | "kind" | "status" | "started_seq" | "finished_seq" | "wait_json">;

/** The row as an entry, or undefined for the journal's other rows. */
export const asEntryRow = <Row extends Pick<JournalRow, "kind" | "started_seq">>(row: Row | undefined) => {
  if (!row) return undefined;
  const { kind, started_seq } = row;
  return kind !== null && started_seq !== null ? { ...row, kind, started_seq } : undefined;
};

/** That an entry is of this name, or is called like a later try of it. A name has no character that means something to GLOB. */
export const isTryOf = (name: string | SQLiteColumn) => or(eq(workflowJournal.activity_name, name), sql`${workflowJournal.activity_name} GLOB ${name} || '#[0-9]*'`);

export const entryKey = (runId: string, name: string): string => `step:${runId}:${name}`;

const OutcomeJson = Schema.fromJsonString(EntryOutcomeSchema);
const decodeOutcome = Schema.decodeUnknownOption(OutcomeJson);
const encodeOutcome = Schema.encodeSync(OutcomeJson);
const decodeArtifact = Schema.decodeUnknownOption(Schema.fromJsonString(ArtifactSchema));
const decodeAgents = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(AskedAgentSchema)));
const decodeWait = Schema.decodeUnknownOption(Schema.fromJsonString(WaitSchema));

/** A finished entry's outcome, or undefined while it is not finished. */
export const entryOutcome = (row: RunEntryRow): EntryOutcome | undefined =>
  row.finished_seq === null ? undefined : Option.getOrUndefined(decodeOutcome(row.result_json));

/** What a wait was asked with. */
export const entryWait = (row: PlacedEntry): Wait | undefined => Option.getOrUndefined(decodeWait(row.wait_json));

/** That an entry stands, and was not forgotten. */
export const LIVE_ENTRY = and(isNotNull(workflowJournal.kind), ne(workflowJournal.status, "invalidated"));
const liveOf = (runId: string) => and(eq(workflowJournal.run_id, runId), LIVE_ENTRY);

const entriesWhere = (db: ControlPlaneSqlite, runId: string, live: boolean): ReadonlyArray<RunEntryRow> =>
  db
    .select()
    .from(workflowJournal)
    .where(live ? liveOf(runId) : and(eq(workflowJournal.run_id, runId), isNotNull(workflowJournal.kind)))
    .orderBy(asc(workflowJournal.started_seq), asc(sql`rowid`))
    .all()
    .flatMap((row) => asEntryRow(row) ?? []);

/** A run's entries as they stand now, in the order they started. */
export const liveEntries = (db: ControlPlaneSqlite, runId: string): ReadonlyArray<RunEntryRow> => entriesWhere(db, runId, true);

/** How many entries a run has as it stands, and what their outcomes take together. SQLite knows that without reading them. */
export const journalSize = (db: ControlPlaneSqlite, runId: string): JournalSize =>
  db
    .select({ entries: count(), bytes: sql`COALESCE(SUM(octet_length(${workflowJournal.result_json})), 0)`.mapWith(Number) })
    .from(workflowJournal)
    .where(liveOf(runId))
    .get() ?? { entries: 0, bytes: 0 };

/** The steps that an attempt has started and not finished. One that an earlier attempt left behind waits until this one gets to it. */
export const stepsUnderWay = (db: ControlPlaneSqlite, { runId, attempt }: { readonly runId: string; readonly attempt: number }): ReadonlyArray<RunEntryRow> =>
  liveEntries(db, runId).filter((entry) => entry.status === "running" && entry.attempt === attempt && !isNote(entry.activity_name));

/** The entries that have finished, in that order. */
const inFinishOrder = <Entry extends PlacedEntry>(entries: ReadonlyArray<Entry>) =>
  entries.flatMap((entry) => (entry.finished_seq === null ? [] : [{ ...entry, finished_seq: entry.finished_seq }])).sort((a, b) => a.finished_seq - b.finished_seq);

/** The same, each with what it gave. */
export const finishedEntries = (
  entries: ReadonlyArray<RunEntryRow>,
): ReadonlyArray<{ readonly row: RunEntryRow; readonly finishedSeq: number; readonly outcome: EntryOutcome }> =>
  inFinishOrder(entries).flatMap((row) => {
    const outcome = entryOutcome(row);
    return outcome === undefined ? [] : [{ row, finishedSeq: row.finished_seq, outcome }];
  });

/** One entry of a run by its name, unless it was forgotten. */
export const findEntry = (db: ControlPlaneSqlite, runId: string, name: string): RunEntryRow | undefined =>
  asEntryRow(db.select().from(workflowJournal).where(eq(workflowJournal.idempotency_key, entryKey(runId, name))).get());

/** The next number of the run's counter. Forgotten entries keep theirs, so a number is never used twice. */
const nextSeq = (db: ControlPlaneSqlite, runId: string): number => {
  const last = db
    .select({ started: max(workflowJournal.started_seq), finished: max(workflowJournal.finished_seq) })
    .from(workflowJournal)
    .where(eq(workflowJournal.run_id, runId))
    .get();
  return Math.max(last?.started ?? 0, last?.finished ?? 0) + 1;
};

interface StartedEntry {
  readonly runId: string;
  readonly name: string;
  readonly kind: EntryKind;
  readonly attempt: number;
  readonly workerId: string;
  readonly at: string;
  /** What a wait was asked with. */
  readonly wait?: Wait | undefined;
  /** When a timer is due. */
  readonly wakeAt?: string | undefined;
  readonly childRunId?: string | undefined;
}

/** Start an entry that is not in the journal yet. */
export const startEntry = (db: ControlPlaneSqlite, started: StartedEntry): RunEntryRow => {
  const { runId, name, kind, attempt, workerId, at, wait, wakeAt, childRunId } = started;
  const seq = nextSeq(db, runId);
  const row = db
    .insert(workflowJournal)
    .values({
      id: newHexId("wfj"),
      run_id: runId,
      activity_name: name,
      idempotency_key: entryKey(runId, name),
      // A timer sleeps, as every durable clock does, so the sweep that wakes clocks finds it.
      status: wait === undefined ? "running" : kind === "timer" ? "sleeping" : "waiting",
      wake_at: wakeAt,
      created_at: at,
      updated_at: at,
      kind,
      started_seq: seq,
      started_at: at,
      attempt,
      worker_id: workerId,
      child_run_id: childRunId,
      wait_json: wait && JSON.stringify(wait),
    })
    .returning()
    .get();
  return { ...row, kind, started_seq: seq };
};

/**
 * Start a step again that an earlier attempt left unfinished. It keeps its first place in the run's
 * order: nothing can have depended on it yet, and what it depends on finished before that.
 */
export const restartEntry = (
  db: ControlPlaneSqlite,
  row: RunEntryRow,
  { attempt, workerId, at }: { readonly attempt: number; readonly workerId: string; readonly at: string },
): void => {
  db.update(workflowJournal)
    .set({ status: "running", attempt, worker_id: workerId, started_at: at, updated_at: at })
    .where(eq(workflowJournal.id, row.id))
    .run();
};

/** Note that a step's try failed for now. False when that was noted already: a worker reports again when it got no answer. */
export const noteRetry = (db: ControlPlaneSqlite, row: RunEntryRow, at: string): boolean =>
  Number(
    db
      .update(workflowJournal)
      .set({ status: "retrying", updated_at: at })
      .where(and(eq(workflowJournal.id, row.id), ne(workflowJournal.status, "retrying")))
      .run().changes,
  ) > 0;

interface EntryFinish {
  readonly outcome: EntryOutcome;
  readonly at: string;
  readonly attempt?: number | undefined;
  readonly workerId?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly score?: number | undefined;
  readonly blockers?: number | undefined;
  readonly artifact?: Artifact | undefined;
  readonly agents?: ReadonlyArray<AskedAgent> | undefined;
}

/** Save how an entry ended. The first outcome stands: false when it had already finished. */
export const finishEntry = (db: ControlPlaneSqlite, row: RunEntryRow, finish: EntryFinish): boolean =>
  Number(
    db
      .update(workflowJournal)
      .set({
        status: finish.outcome.ok ? "completed" : "failed",
        result_json: encodeOutcome(finish.outcome),
        finished_seq: nextSeq(db, row.run_id),
        finished_at: finish.at,
        updated_at: finish.at,
        awaited: null,
        ...(finish.attempt === undefined ? {} : { attempt: finish.attempt }),
        ...(finish.workerId === undefined ? {} : { worker_id: finish.workerId }),
        ...(finish.durationMs === undefined ? {} : { duration_ms: finish.durationMs }),
        ...(finish.score === undefined ? {} : { score: finish.score }),
        ...(finish.blockers === undefined ? {} : { blockers: finish.blockers }),
        ...(finish.artifact === undefined ? {} : { artifact_json: JSON.stringify(finish.artifact) }),
        ...(finish.agents === undefined ? {} : { agents_json: JSON.stringify(finish.agents) }),
      })
      .where(and(eq(workflowJournal.id, row.id), isNull(workflowJournal.finished_seq), ne(workflowJournal.status, "invalidated")))
      .run().changes,
  ) > 0;

/** Add what one try of a step cost to its entry. */
export const addEntryCost = (db: ControlPlaneSqlite, row: RunEntryRow, millicents: number): void => {
  db.update(workflowJournal)
    .set({ cost_millicents: sql`COALESCE(${workflowJournal.cost_millicents}, 0) + ${millicents}` })
    .where(eq(workflowJournal.id, row.id))
    .run();
};

/** Say which waits put the run down. Only their answers wake it; one the workflow no longer asks for does not. */
export const markAwaited = (db: ControlPlaneSqlite, runId: string, names: ReadonlyArray<string>): void => {
  const unfinished = and(eq(workflowJournal.run_id, runId), isNotNull(workflowJournal.kind), isNull(workflowJournal.finished_seq));
  db.update(workflowJournal).set({ awaited: null }).where(unfinished).run();
  db.update(workflowJournal)
    .set({ awaited: 1 })
    .where(and(unfinished, ne(workflowJournal.status, "invalidated"), inArray(workflowJournal.activity_name, [...names])))
    .run();
};

/**
 * Forget entries: their rows stay for history, marked and re-keyed so that the workflow does that
 * work again. A signal's waiter goes with its entry. Returns the keys freed.
 */
export const forgetEntries = (db: ControlPlaneSqlite, rows: ReadonlyArray<RunEntryRow>, at: string): ReadonlyArray<string> => {
  for (const row of rows) {
    db.update(workflowJournal)
      .set({ status: "invalidated", idempotency_key: `${row.idempotency_key}#invalidated:${row.id}`, awaited: null, updated_at: at })
      .where(eq(workflowJournal.id, row.id))
      .run();
    if (row.kind === "signal" && row.finished_seq === null) {
      db.update(workflowSignals)
        .set({ status: "timed_out" })
        .where(and(eq(workflowSignals.run_id, row.run_id), eq(workflowSignals.signal_name, row.activity_name), eq(workflowSignals.status, "waiting")))
        .run();
    }
  }
  return rows.map((row) => row.idempotency_key);
};

/** Forget what a run that has ended left unfinished: waits nobody needs, and steps cut off half way. */
export const forgetUnfinishedEntries = (db: ControlPlaneSqlite, runId: string, at: string): void => {
  forgetEntries(
    db,
    liveEntries(db, runId).filter((row) => row.finished_seq === null),
    at,
  );
};

/** The step that an entry stands for: the first try of its activity, where that failed and this is a later one. */
export const placeToGoBack = (entries: ReadonlyArray<Pick<RunEntryRow, "activity_name" | "status">>, name: string): string => {
  const first = firstTryOf(name);
  return entries.some(({ activity_name, status }) => activity_name === first && status === "failed") ? first : name;
};

/** The entries that failed, without the tries that a later one of the same activity made good. */
export const failedEntries = (entries: ReadonlyArray<RunEntryRow>): ReadonlyArray<RunEntryRow> => {
  const good = new Set(entries.flatMap(({ activity_name, status }) => (status === "completed" ? [placeToGoBack(entries, activity_name)] : [])));
  return entries.filter(({ activity_name, status }) => status === "failed" && !good.has(placeToGoBack(entries, activity_name)));
};

/**
 * What a run does again when it goes back to `row`: that entry, and every one that started after it
 * finished. An entry that started before then cannot have used its value, so it stands. So does what the later tries
 * of an activity noted for the next, but what the step waited for itself it waits for anew.
 */
export const entriesFrom = (entries: ReadonlyArray<RunEntryRow>, row: RunEntryRow): ReadonlyArray<RunEntryRow> => {
  const { finished_seq: finished, activity_name: step } = row;
  const isItsNote = (name: string) => isNote(name) && stepOfEntry(name) === step;
  return entries.filter((entry) => entry.id === row.id || (isItsNote(entry.activity_name) ? entry.wait_json !== null : finished !== null && entry.started_seq > finished));
};

/**
 * Where a rewind goes when neither the reviewer nor the workflow says: the last step that finished
 * before the review started. A judge only comments on work, so it is chosen only when there is no step.
 */
export const entryBefore = (entries: ReadonlyArray<PlacedEntry>, review: PlacedEntry): string | undefined => {
  const before = inFinishOrder(entries).filter((entry) => entry.finished_seq < review.started_seq && !isNote(entry.activity_name));
  const last = before.filter(({ kind }) => kind === "step").at(-1) ?? before.filter(({ kind }) => kind === "eval").at(-1);
  return last?.activity_name;
};

/**
 * The names a run may be sent back to: the steps and child runs it has finished, in that order. Going back to a
 * judge would only judge the same work again, a note belongs to its step, and the tries of an activity are one place.
 */
export const placesToGoBack = (entries: ReadonlyArray<PlacedEntry>): ReadonlyArray<string> =>
  inFinishOrder(entries).flatMap(({ activity_name: name, kind }) =>
    (kind === "step" || kind === "child") && !isNote(name) && placeToGoBack(entries, name) === name ? [name] : [],
  );

/** The last value that an entry of this name, or a later try of the same activity, gave before the run was sent back past it. */
export const forgottenValue = (db: ControlPlaneSqlite, runId: string, name: string): Schema.Json | undefined => {
  const rows = db
    .select()
    .from(workflowJournal)
    .where(
      and(
        eq(workflowJournal.run_id, runId),
        isTryOf(name),
        eq(workflowJournal.status, "invalidated"),
        isNotNull(workflowJournal.finished_seq),
      ),
    )
    .orderBy(desc(workflowJournal.finished_seq))
    .all();
  for (const row of rows) {
    const entry = asEntryRow(row);
    const outcome = entry && entryOutcome(entry);
    if (outcome?.ok) return outcome.value;
  }
  return undefined;
};

/** The last entry of this name that was forgotten. */
export const lastForgotten = (db: ControlPlaneSqlite, runId: string, name: string) =>
  db
    .select()
    .from(workflowJournal)
    .where(and(eq(workflowJournal.run_id, runId), eq(workflowJournal.activity_name, name), eq(workflowJournal.status, "invalidated")))
    .orderBy(desc(workflowJournal.started_seq))
    .limit(1)
    .get();

/**
 * Whether nobody heard how the last try at an entry of this name ended, before the entry was forgotten: its run was
 * cancelled, or the last attempt was lost with its worker.
 */
export const wasCutOff = (db: ControlPlaneSqlite, runId: string, name: string): boolean => {
  const last = lastForgotten(db, runId, name);
  if (last?.finished_seq === null) return true;
  const entry = asEntryRow(last);
  const outcome = entry && entryOutcome(entry);
  return outcome?.ok === false && outcome.error.signature === WORKER_LOST;
};

/** The last verdict on the run's work, and whether anybody, or the factory's rule, approved it since. */
export const lastVerdict = (
  entries: ReadonlyArray<RunEntryRow>,
): { readonly name: string; readonly score: number; readonly blockers: number; readonly approvedSince: boolean } | undefined => {
  const finished = finishedEntries(entries).filter(({ outcome }) => outcome.ok);
  const verdict = finished.filter(({ row }) => row.kind === "eval" && row.score !== null).at(-1);
  if (!verdict || verdict.row.score === null) return undefined;
  return {
    name: verdict.row.activity_name,
    score: verdict.row.score,
    blockers: verdict.row.blockers ?? 0,
    approvedSince: finished.some(({ row, finishedSeq }) => row.kind === "review" && finishedSeq > verdict.finishedSeq),
  };
};

const isPersonsAnswer = Schema.is(Schema.Struct({ automatic: Schema.Literal(false) }));

/** Whether a person, and not the factory's rule, approved the work at one of these reviews. */
export const approvedByPerson = (entries: ReadonlyArray<RunEntryRow>): boolean =>
  finishedEntries(entries).some(({ row, outcome }) => row.kind === "review" && outcome.ok && isPersonsAnswer(outcome.value));

/** Give a parent's entry the outcome of the child run it waits on. Returns the entry as it was, if one still waited. */
export const settleChildEntry = (
  db: ControlPlaneSqlite,
  child: { readonly parentRunId: string; readonly runId: string; readonly outcome: EntryOutcome; readonly at: string },
): RunEntryRow | undefined => {
  const row = asEntryRow(
    db
      .select()
      .from(workflowJournal)
      .where(
        and(
          eq(workflowJournal.run_id, child.parentRunId),
          eq(workflowJournal.child_run_id, child.runId),
          isNull(workflowJournal.finished_seq),
          ne(workflowJournal.status, "invalidated"),
        ),
      )
      .get(),
  );
  return row && finishEntry(db, row, { outcome: child.outcome, at: child.at }) ? row : undefined;
};

/**
 * The entry that a run failed with: the last one that failed this way. After a child's failure that the workflow
 * got over, a step of its own may fail the same way.
 */
export const lastFailure = (entries: ReadonlyArray<RunEntryRow>, signature: string | undefined): RunEntryRow | undefined =>
  finishedEntries(entries)
    .filter(({ outcome }) => !outcome.ok && outcome.error.signature === signature)
    .at(-1)?.row;

/** Whether what a run failed with came from a child run it waited for. */
export const failedByChild = (db: ControlPlaneSqlite, runId: string, signature: string): boolean =>
  lastFailure(liveEntries(db, runId), signature)?.kind === "child";

const ENTRY_STATUS: Readonly<Record<string, RunEntry["status"]>> = {
  running: "running",
  retrying: "running",
  waiting: "waiting",
  sleeping: "waiting",
  completed: "completed",
  failed: "failed",
};

/** Whom a step asked. */
export const askedAgents = (row: RunEntryRow): ReadonlyArray<AskedAgent> => Option.getOrElse(decodeAgents(row.agents_json), () => []);

/** Every entry of a run, forgotten ones included, in the order they started. */
export const listRunEntries = (db: ControlPlaneSqlite, runId: string): ReadonlyArray<RunEntry> =>
  entriesWhere(db, runId, false).map((row): RunEntry => {
    const wait = entryWait(row);
    const agents = Option.getOrUndefined(decodeAgents(row.agents_json));
    return {
      name: row.activity_name,
      kind: row.kind,
      status: ENTRY_STATUS[row.status] ?? "forgotten",
      startedSeq: row.started_seq,
      finishedSeq: row.finished_seq,
      startedAt: row.started_at ?? row.created_at,
      finishedAt: row.finished_at,
      attempt: row.attempt ?? 0,
      workerId: row.worker_id,
      durationMs: row.duration_ms,
      costMillicents: row.cost_millicents,
      score: row.score,
      blockers: row.blockers,
      outcome: entryOutcome(row) ?? null,
      artifact: Option.getOrNull(decodeArtifact(row.artifact_json)),
      wakeAt: row.wake_at,
      childRunId: row.child_run_id,
      ...(wait?.kind === "review" && wait.show !== undefined ? { show: wait.show } : {}),
      ...(agents ? { agents } : {}),
    };
  });
