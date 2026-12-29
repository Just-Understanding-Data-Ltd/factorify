/**
 * How much work went through each factory in some time, and what waits now. It is read from the log, which outlives the
 * journal of a run: every change of a run's status is a line there, written by the state machine with the change itself.
 */
import { and, asc, count, eq, gte, inArray, isNotNull, lt, min, notInArray, type SQL, sql } from "drizzle-orm";
import { Array as Arr, type Effect, Schema } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite } from "@factorify/runtime";
import { isNote } from "@factorify/sdk/protocol";
import { BUILT_IN_FACTORIES } from "./built-in";
import { failuresOf, factsOfRun, type FlowFact, flowOf, type RunFailures, type RunFlow, type StepTime, stepTimesOf, type WaitingNow } from "./run-flow";
import { CLOSING_EVENTS, OPEN_RUN_STATUSES } from "./run-status";
import { askedWorkspace, runsOfWorkspace } from "./run-workspace";
import { factoryEvents, factoryRuns } from "./schema";

/** The lines of the log that say how a run began and what status it went to. */
const CHANGES = ["run_created", "run_claimed", "run_transitioned", "run_reset", ...Object.values(CLOSING_EVENTS).flat()];

/** The instants at which a step of the time begins, and at which the next one does. */
interface TimeStep {
  readonly start: number;
  readonly end: number;
}

export interface ThroughputPeriod {
  /** The time, cut into steps that follow each other. */
  readonly steps: ReadonlyArray<TimeStep>;
  /** All of it is counted until here, which may be in the middle of a step. The steps are whole. */
  readonly until: number;
  readonly now: number;
  /** Only this factory. */
  readonly factoryId?: string | undefined;
  /** Only the runs of this workspace: none of another, and none that belongs to none. */
  readonly workspaceId?: string | undefined;
}

/** Whose runs are asked about. */
type Whose = Pick<ThroughputPeriod, "factoryId" | "workspaceId">;

/** The figures of a time, in all and for each of its steps. */
export interface FlowOverTime extends RunFlow {
  readonly steps: ReadonlyArray<RunFlow & { readonly start: string }>;
}

export interface FactoryThroughput extends FlowOverTime {
  readonly factoryId: string;
  readonly workflowSteps: ReadonlyArray<StepTime>;
  readonly failures: ReadonlyArray<RunFailures>;
}

export interface Throughput {
  readonly all: FlowOverTime;
  /** Every factory of which the log says something in that time, by its id. */
  readonly factories: ReadonlyArray<FactoryThroughput>;
}

const iso = (at: number): string => new Date(at).toISOString();

const payload = (field: string): SQL => sql`json_extract(${factoryEvents.payload_json}, ${`$.${field}`})`;

const Text = Schema.NullOr(Schema.String);
const ChangeRows = Schema.Array(Schema.Struct({ runId: Schema.String, factoryId: Schema.String, type: Schema.String, at: Schema.String, step: Text, from: Text, to: Text, signature: Text, reason: Text }));
const TryRows = Schema.Array(Schema.Struct({ factoryId: Schema.String, step: Schema.String, ok: Schema.NullOr(Schema.Number), durationMs: Schema.NullOr(Schema.Number) }));

/** SQLite takes no more values than this in one list. */
const MOST_IDS = 500;

/** What the control plane itself wrote of the runs of the factories that people work with, or of one of them, and with a workspace only of its runs. */
const written = (db: ControlPlaneSqlite, { factoryId, workspaceId }: Whose): SQL | undefined =>
  and(
    eq(factoryEvents.source, "control-plane"),
    isNotNull(factoryEvents.factory_id),
    factoryId === undefined ? notInArray(factoryEvents.factory_id, [...BUILT_IN_FACTORIES]) : eq(factoryEvents.factory_id, factoryId),
    workspaceId === undefined ? undefined : inArray(factoryEvents.run_id, runsOfWorkspace(db, workspaceId)),
  );

/**
 * What counts of every run that changed between two instants. A run is followed from its beginning, which may lie long
 * before: so this takes as long as those runs have lines in the log.
 */
const factsBetween = (db: ControlPlaneSqlite, from: string, until: string, whose: Whose): ReadonlyArray<FlowFact> => {
  const changed = db
    .selectDistinct({ runId: factoryEvents.run_id })
    .from(factoryEvents)
    .where(and(inArray(factoryEvents.event_type, CHANGES), written(db, whose), gte(factoryEvents.occurred_at, from), lt(factoryEvents.occurred_at, until)))
    .all()
    .flatMap(({ runId }) => (runId === null ? [] : [runId]));
  return Arr.chunksOf(changed, MOST_IDS).flatMap((runIds) => {
    const lines = Schema.decodeUnknownSync(ChangeRows)(
      db
        .select({
          runId: factoryEvents.run_id,
          factoryId: factoryEvents.factory_id,
          type: factoryEvents.event_type,
          at: factoryEvents.occurred_at,
          step: factoryEvents.stage_id,
          from: payload("fromStatus"),
          to: payload("toStatus"),
          signature: payload("errorSignature"),
          reason: payload("reason"),
        })
        .from(factoryEvents)
        .where(and(inArray(factoryEvents.run_id, runIds), inArray(factoryEvents.event_type, CHANGES), written(db, whose), lt(factoryEvents.occurred_at, until)))
        // Of two lines of one instant, the one that was written first.
        .orderBy(asc(factoryEvents.occurred_at), asc(sql`rowid`))
        .all(),
    );
    return Object.values(Arr.groupBy(lines, ({ runId }) => runId)).flatMap(factsOfRun);
  });
};

/** The tries of workflows' steps that ended between two instants, by factory. What a step only noted down is none. */
const triesBetween = (db: ControlPlaneSqlite, from: string, until: string, whose: Whose) =>
  Schema.decodeUnknownSync(TryRows)(
    db
      .select({ factoryId: factoryEvents.factory_id, step: factoryEvents.stage_id, ok: payload("ok"), durationMs: payload("durationMs") })
      .from(factoryEvents)
      .where(and(eq(factoryEvents.event_type, "run_stage_completed"), isNotNull(factoryEvents.stage_id), written(db, whose), gte(factoryEvents.occurred_at, from), lt(factoryEvents.occurred_at, until)))
      .all(),
  ).filter(({ step }) => !isNote(step));

/** The figures of these facts in all, until an instant, and for each whole step. */
const overTime = (facts: ReadonlyArray<FlowFact>, { steps, until, now }: ThroughputPeriod): FlowOverTime => {
  const start = steps[0]?.start ?? until;
  return {
    ...flowOf(facts.filter(({ at }) => at < until), Math.min(until, now) - start),
    steps: steps.map((step) => ({ start: iso(step.start), ...flowOf(facts.filter(({ at }) => step.start <= at && at < step.end), Math.min(step.end, now) - step.start) })),
  };
};

const countIf = (condition: SQL | undefined): SQL<number> => sql`COUNT(*) FILTER (WHERE ${condition})`.mapWith(Number);

export const makeRunThroughput = (db: ControlPlaneSqlite) => ({
  /** What went through each factory in a time, and through all of them together. */
  between: (period: ThroughputPeriod): Effect.Effect<Throughput, ControlPlaneError> =>
    attempt("all", () => {
      const { steps, until } = period;
      const [from, end] = [iso(steps[0]?.start ?? until), iso(steps.at(-1)?.end ?? until)];
      const facts = factsBetween(db, from, end, period).filter(({ at }) => at >= Date.parse(from));
      const tries = triesBetween(db, from, iso(until), period);
      const factoryIds = [...new Set([...facts.map((fact) => fact.factoryId), ...tries.map((each) => each.factoryId)])].sort();
      return {
        all: overTime(facts, period),
        factories: factoryIds.map((id) => {
          const own = facts.filter((fact) => fact.factoryId === id);
          return {
            factoryId: id,
            ...overTime(own, period),
            workflowSteps: stepTimesOf(tries.filter((each) => each.factoryId === id).map(({ step, ok, durationMs }) => ({ step, ok: ok !== 0, durationMs }))),
            failures: failuresOf(own.filter(({ at }) => at < until)),
          };
        }),
      };
    }),

  /** The runs of each factory that are not over, by what they wait for. A factory without one is not among them. */
  waitingNow: ({ factoryId, workspaceId }: Whose = {}): Effect.Effect<ReadonlyArray<WaitingNow & { readonly factoryId: string }>, ControlPlaneError> =>
    attempt("all", () =>
      db
        .select({
          factoryId: factoryRuns.factory_id,
          queued: countIf(eq(factoryRuns.status, "queued")),
          running: countIf(eq(factoryRuns.status, "running")),
          asleep: countIf(eq(factoryRuns.status, "sleeping")),
          waitingForPerson: countIf(eq(factoryRuns.status, "waiting-human-review")),
          longestQueuedSince: min(sql`CASE WHEN ${eq(factoryRuns.status, "queued")} THEN ${factoryRuns.updated_at} END`).mapWith(String),
          open: count(),
        })
        .from(factoryRuns)
        .where(
          and(
            inArray(factoryRuns.status, [...OPEN_RUN_STATUSES]),
            factoryId === undefined ? notInArray(factoryRuns.factory_id, [...BUILT_IN_FACTORIES]) : eq(factoryRuns.factory_id, factoryId),
            askedWorkspace(workspaceId),
          ),
        )
        .groupBy(factoryRuns.factory_id)
        .orderBy(asc(factoryRuns.factory_id))
        .all()
        .map(({ open: _open, ...waiting }) => waiting),
    ),
});

export type RunThroughput = ReturnType<typeof makeRunThroughput>;
