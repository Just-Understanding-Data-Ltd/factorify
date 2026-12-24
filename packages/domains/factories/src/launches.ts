/**
 * The launches of a factory's supervisor. Each is a run of Factorify's own factory for them, whose input names the
 * factory that is looked after, so there is no table of them. Every function joins the caller's transaction.
 */
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, like, lte, max, min, notLike, or, type SQL, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { type Span, SUPERVISOR_FACTORY_ID } from "@domains/factory-runs";
import { factoryEvents, factoryRuns, workflowJournal } from "@domains/factory-runs/schema";
import { type ControlPlaneSqlite, decodeStrings } from "@factorify/runtime";
import { NOTE_MARK } from "@factorify/sdk/protocol";
import { LaunchInput, Look, LOOK } from "@factorify/supervisor/launch";
import { type FactoryStopRow, letThrough, openStop } from "./factory-stops";

const isLaunchFor = (factoryId: string): SQL | undefined =>
  and(eq(factoryRuns.factory_id, SUPERVISOR_FACTORY_ID), sql`json_extract(${factoryRuns.manifest_json}, '$.payload.factoryId') = ${factoryId}`);

const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ payload: LaunchInput })));

/** What a run was started with that is a launch, or undefined for any other. */
export const launchInput = (run: { readonly factory_id: string; readonly manifest_json: string }): LaunchInput | undefined =>
  run.factory_id === SUPERVISOR_FACTORY_ID ? Option.getOrUndefined(decodeManifest(run.manifest_json))?.payload : undefined;

/** The launches for a factory, the newest first. */
export const listLaunches = (db: ControlPlaneSqlite, factoryId: string, limit: number) =>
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
    .where(isLaunchFor(factoryId))
    .orderBy(desc(factoryRuns.created_at), desc(factoryRuns.id))
    .limit(limit)
    .all();

const decodeLook = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ ok: Schema.Literal(true), value: Look })));

/** The looks at a factory that came to their end, the newest first. A launch starts only when the one before it is over, so they follow each other. */
export const lastLooks = (db: ControlPlaneSqlite, factoryId: string, limit: number) =>
  db
    .select({ launchId: workflowJournal.run_id, step: workflowJournal.activity_name, resultJson: workflowJournal.result_json })
    .from(factoryRuns)
    .innerJoin(workflowJournal, eq(workflowJournal.run_id, factoryRuns.id))
    .where(
      and(
        isLaunchFor(factoryId),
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
 * Up to when a factory was looked at, so that what came after it is new. Of launches whose history was deleted, only
 * when they began is known still. Undefined when nobody has looked yet.
 */
export const lookedUntil = (db: ControlPlaneSqlite, factoryId: string): string | undefined =>
  lastLooks(db, factoryId, 1)[0]?.until ??
  db
    .select({ at: max(factoryRuns.created_at) })
    .from(factoryRuns)
    .where(and(isLaunchFor(factoryId), eq(factoryRuns.status, "passed"), isNotNull(factoryRuns.history_pruned_at)))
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
 * Whether a person asked for a look within a span that is still to come. What they asked before the newest launch began
 * is that one's to answer, and with ending it they took back what they had asked meanwhile.
 */
export const isAskOpen = (db: ControlPlaneSqlite, factoryId: string, span: Span): boolean => {
  const [newest] = listLaunches(db, factoryId, 1);
  const ended =
    newest &&
    db
      .select({ at: min(factoryEvents.occurred_at) })
      .from(factoryEvents)
      .where(and(eq(factoryEvents.run_id, newest.id), inArray(factoryEvents.event_type, ["run_cancel_requested", "run_cancelled", "run_terminated"])))
      .get()?.at;
  const answered = ended ?? newest?.createdAt;
  return asksWithin(db, factoryId, span).some(({ at }) => answered === undefined || at > answered);
};

/**
 * How many changes of its code a factory's supervisor has put to use for the problem it has now: since it stopped the
 * factory, or since this launch began. A person who asks for another look, or starts the factory, gives it all its tries again.
 */
export const changesTried = (db: ControlPlaneSqlite, factoryId: string, launchedAt: string): number => {
  const stop = openStop(db, factoryId);
  const began = stop?.stopped_by === "supervisor" && stop.stopped_at < launchedAt ? stop.stopped_at : launchedAt;
  const ofFactory = (...conditions: ReadonlyArray<SQL | undefined>) => and(eq(factoryEvents.factory_id, factoryId), ...conditions);
  const anew = db
    .select({ at: max(factoryEvents.occurred_at) })
    .from(factoryEvents)
    .where(ofFactory(or(eq(factoryEvents.event_type, "supervisor_asked"), and(eq(factoryEvents.event_type, "factory_started"), eq(factoryEvents.actor, "operator")))))
    .get()?.at;
  const since = anew && anew > began ? anew : began;
  return db.$count(factoryEvents, ofFactory(eq(factoryEvents.event_type, "supervisor_change_loaded"), gte(factoryEvents.occurred_at, since))).sync();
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
 * Whom the run is kept from that is to show that a change holds, with those that it starts: the worker processes that
 * had the code from before when the change was loaded. Undefined while a stop lets no such run through.
 */
export const trialOfChange = (db: ControlPlaneSqlite, stop: FactoryStopRow): { readonly runId: string; readonly keptFrom: ReadonlyArray<string> } | undefined => {
  const runId = letThrough(stop);
  if (runId === null || stop.changed === null) return undefined;
  const last = db
    .select({ behind: sql`json_extract(${factoryEvents.payload_json}, '$.behind')`.mapWith(String) })
    .from(factoryEvents)
    .where(and(eq(factoryEvents.factory_id, stop.factory_id), eq(factoryEvents.event_type, "supervisor_change_loaded")))
    .orderBy(desc(factoryEvents.occurred_at), desc(sql`rowid`))
    .limit(1)
    .get();
  return { runId, keptFrom: Option.getOrElse(decodeStrings(last?.behind), () => []) };
};
