/**
 * The launches of a factory's supervisor. Each is a run of Factorify's own factory for them, whose input names the
 * factory that is looked after, so there is no table of them. Every function joins the caller's transaction.
 */
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, like, lte, max, min, notLike, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { lastSentBackBy, type Span, SUPERVISOR_FACTORY_ID } from "@domains/factory-runs";
import { factoryEvents, factoryRuns, workflowJournal } from "@domains/factory-runs/schema";
import { type ControlPlaneSqlite, decodeStrings } from "@factorify/runtime";
import { NOTE_MARK } from "@factorify/sdk/protocol";
import { LaunchInput, Look, LOOK } from "@factorify/supervisor/launch";
import { openStop } from "./factory-stops";

const isLaunchFor = (factoryId: string): SQL | undefined =>
  and(eq(factoryRuns.factory_id, SUPERVISOR_FACTORY_ID), sql`json_extract(${factoryRuns.manifest_json}, '$.payload.factoryId') = ${factoryId}`);

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ payload: LaunchInput })));

/** What a run was started with that is a launch, or undefined for any other. */
export const launchInput = (run: { readonly factory_id: string; readonly manifest_json: string }): LaunchInput | undefined =>
  run.factory_id === SUPERVISOR_FACTORY_ID ? Option.getOrUndefined(decodeManifest(run.manifest_json))?.payload : undefined;

/** Up to this moment, or without any limit. What is dated later than now was dated by a clock that was ahead: it is no longer the newest once that is put right. */
const upTo = (time: SQLWrapper, by: string | undefined): SQL | undefined => (by === undefined ? undefined : sql`${time} <= ${by}`);

/** The launches for a factory, the newest first; with `by`, of those that began by then. */
export const listLaunches = (db: ControlPlaneSqlite, factoryId: string, limit: number, by?: string) =>
  db
    .select({
      id: factoryRuns.id,
      status: factoryRuns.status,
      attempts: factoryRuns.attempts,
      costMillicents: factoryRuns.cost_millicents,
      createdAt: factoryRuns.created_at,
      updatedAt: factoryRuns.updated_at,
    })
    .from(factoryRuns)
    .where(and(isLaunchFor(factoryId), upTo(factoryRuns.created_at, by)))
    .orderBy(desc(factoryRuns.created_at), desc(factoryRuns.id))
    .limit(limit)
    .all();

const decodeLook = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ ok: Schema.Literal(true), value: Look })));

/**
 * The looks at a factory that came to their end, the newest first; with `by`, of those that looked no further. A launch
 * starts only when the one before it is over, so they follow each other.
 */
export const lastLooks = (db: ControlPlaneSqlite, factoryId: string, limit: number, by?: string) =>
  db
    .select({ launchId: workflowJournal.run_id, step: workflowJournal.activity_name, resultJson: workflowJournal.result_json })
    .from(factoryRuns)
    .innerJoin(workflowJournal, eq(workflowJournal.run_id, factoryRuns.id))
    .where(
      and(
        isLaunchFor(factoryId),
        upTo(factoryRuns.created_at, by),
        upTo(sql`json_extract(${workflowJournal.result_json}, '$.value.until')`, by),
        like(workflowJournal.activity_name, `${LOOK}%`),
        notLike(workflowJournal.activity_name, `%${NOTE_MARK}%`),
        // The plus keeps SQLite from the index on states, by which it would go through every entry of every run.
        eq(sql`+${workflowJournal.status}`, "completed"),
      ),
    )
    .orderBy(desc(factoryRuns.created_at), desc(factoryRuns.id), desc(workflowJournal.finished_seq))
    .limit(limit)
    .all()
    .flatMap(({ launchId, step, resultJson }) =>
      Option.match(decodeLook(resultJson), { onNone: () => [], onSome: ({ value: { until, found } }) => [{ launchId, step, until, found }] }),
    );

/**
 * Up to when a factory was looked at, as far as `now`, so that what came after it is new. Of launches whose history was
 * deleted, only when they began is known still. Undefined when nobody has looked yet.
 */
export const lookedUntil = (db: ControlPlaneSqlite, factoryId: string, now: string): string | undefined =>
  lastLooks(db, factoryId, 1, now)[0]?.until ??
  db
    .select({ at: max(factoryRuns.created_at) })
    .from(factoryRuns)
    .where(and(isLaunchFor(factoryId), upTo(factoryRuns.created_at, now), eq(factoryRuns.status, "passed"), isNotNull(factoryRuns.history_pruned_at)))
    .get()?.at ??
  undefined;

const message = sql`json_extract(${factoryEvents.payload_json}, '$.message')`.mapWith(String);

/** The times within a span that a person asked for a look at a factory, the first first, with what they wrote to its supervisor. */
export const asksWithin = (db: ControlPlaneSqlite, factoryId: string, { since, until }: Span): ReadonlyArray<{ readonly at: string; readonly message?: string }> =>
  db
    .select({ at: factoryEvents.occurred_at, message })
    .from(factoryEvents)
    .where(
      and(
        eq(factoryEvents.factory_id, factoryId),
        eq(factoryEvents.event_type, "supervisor_asked"),
        gt(factoryEvents.occurred_at, since),
        lte(factoryEvents.occurred_at, until),
      ),
    )
    .orderBy(asc(factoryEvents.occurred_at), asc(sql`rowid`))
    .all()
    .map((ask) => (ask.message === null ? { at: ask.at } : ask));

/**
 * Whether a person asked for a look within a span that ends now, and it is still to come. What they asked before the newest launch began
 * is that one's to answer, and with ending it they took back what they had asked meanwhile.
 */
export const isAskOpen = (db: ControlPlaneSqlite, factoryId: string, span: Span): boolean => {
  const [newest] = listLaunches(db, factoryId, 1, span.until);
  const ended =
    newest &&
    db
      .select({ at: min(factoryEvents.occurred_at) })
      .from(factoryEvents)
      .where(and(eq(factoryEvents.run_id, newest.id), upTo(factoryEvents.occurred_at, span.until), inArray(factoryEvents.event_type, ["run_cancel_requested", "run_cancelled", "run_terminated"])))
      .get()?.at;
  const answered = ended ?? newest?.createdAt;
  return asksWithin(db, factoryId, span).some(({ at }) => answered === undefined || at > answered);
};

/**
 * How many changes of its code a factory's supervisor has put to use for the problem it has now: in this launch, and since
 * it stopped the factory. A person who asks for another look, or starts the factory, gives it all its tries again. What came
 * after that goes by the order in which it was put on record, as a clock that was ahead may have dated either.
 */
export const changesTried = (db: ControlPlaneSqlite, factoryId: string, launchId: string): number => {
  const stop = openStop(db, factoryId);
  const ofFactory = (...conditions: ReadonlyArray<SQL | undefined>) => and(eq(factoryEvents.factory_id, factoryId), ...conditions);
  const anew = db
    .select({ row: sql`MAX(rowid)`.mapWith(Number) })
    .from(factoryEvents)
    .where(ofFactory(or(eq(factoryEvents.event_type, "supervisor_asked"), and(eq(factoryEvents.event_type, "factory_started"), eq(factoryEvents.actor, "operator")))))
    .get()?.row;
  const ofThisProblem = or(eq(factoryEvents.run_id, launchId), stop?.stopped_by === "supervisor" ? gte(factoryEvents.occurred_at, stop.stopped_at) : undefined);
  return db.$count(factoryEvents, ofFactory(eq(factoryEvents.event_type, "supervisor_change_loaded"), ofThisProblem, sql`rowid > ${anew ?? 0}`)).sync();
};

/** Whether this change is on record already. A worker that lost the answer says it once more. */
export const isChangeOnRecord = (db: ControlPlaneSqlite, factoryId: string, changeId: string): boolean =>
  db
    .select({ id: factoryEvents.event_id })
    .from(factoryEvents)
    .where(
      and(
        eq(factoryEvents.factory_id, factoryId),
        eq(factoryEvents.event_type, "supervisor_change_loaded"),
        sql`json_extract(${factoryEvents.payload_json}, '$.changeId') = ${changeId}`,
      ),
    )
    .limit(1)
    .get() !== undefined;

/**
 * The runs that supervisors sent back since the last change of their factory's code to see whether it holds, and whom each
 * is kept from, with those that it starts: the worker processes that had the code from before when the change was loaded.
 */
export const trialsOfChanges = (db: ControlPlaneSqlite, since: string): ReadonlyMap<string, ReadonlyArray<string>> => {
  const changes = db
    .select({ factoryId: factoryEvents.factory_id, at: factoryEvents.occurred_at, behind: sql`json_extract(${factoryEvents.payload_json}, '$.behind')`.mapWith(String) })
    .from(factoryEvents)
    .where(and(eq(factoryEvents.event_type, "supervisor_change_loaded"), gte(factoryEvents.occurred_at, since)))
    .orderBy(asc(factoryEvents.occurred_at), asc(sql`rowid`))
    .all();
  // Of each factory the last one counts.
  const last = new Map(changes.flatMap((change) => (change.factoryId === null ? [] : [[change.factoryId, change] as const])));
  return new Map(
    [...last].flatMap(([factoryId, { at, behind }]) => {
      const runId = lastSentBackBy(db, factoryId, "supervisor", at);
      return runId === undefined ? [] : [[runId, Option.getOrElse(decodeStrings(behind), () => [])] as const];
    }),
  );
};
