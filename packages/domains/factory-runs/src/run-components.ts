/**
 * How the components of the work did between two instants, read from what outlives a step: the activities of the runs,
 * the spans of their steps and of the parts that a step told of, and the events of the tries. component-flow.ts has
 * the rules.
 */
import { and, eq, gte, inArray, isNotNull, lt, notInArray, type SQL, sql } from "drizzle-orm";
import { Array as Arr, type Effect, Option, Schema } from "effect";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, parseStrings } from "@factorify/runtime";
import { BUILT_IN_FACTORIES } from "./built-in";
import { type Component, componentsOf, type Execution } from "./component-flow";
import { decodeFailure } from "./run-attempts";
import { askedWorkspace, runsOfWorkspace } from "./run-workspace";
import { factoryEvents, factoryRuns, runActivities, runSpans } from "./schema";

export interface ComponentsPeriod {
  readonly from: number;
  /** Everything is counted until here. */
  readonly until: number;
  readonly now: number;
  /** Only this factory. */
  readonly factoryId?: string | undefined;
  /** Only the runs of this workspace: none of another, and none that belongs to none. */
  readonly workspaceId?: string | undefined;
}

/** What is known of the work besides its runs. */
export interface WorkDone {
  /**
   * The time of the tries of steps that had the GPU or a part of it, of those that ended in the time. Null when no step
   * that ended said what it takes of its worker, as with an older worker: never 0 for that.
   */
  readonly gpuMs: number | null;
  /** What the tries of steps that ended in the time cost, by what their workers said. */
  readonly spentMillicents: number;
  readonly components: ReadonlyArray<Component>;
}

export interface ComponentsOverTime {
  readonly all: WorkDone;
  /** Every factory of which something ended in the time, by its id. */
  readonly factories: ReadonlyArray<WorkDone & { readonly factoryId: string }>;
}

const iso = (at: number): string => new Date(at).toISOString();

/** The runs of the factories that people work with, or of one of them, and with a workspace only its runs. */
const asked = ({ factoryId, workspaceId }: ComponentsPeriod): SQL | undefined =>
  and(factoryId === undefined ? notInArray(factoryRuns.factory_id, [...BUILT_IN_FACTORIES]) : eq(factoryRuns.factory_id, factoryId), askedWorkspace(workspaceId));

/** What a span says of itself besides its times. A worker writes it, so anything may be missing. */
const SaidSchema = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite]));
const readSaid = Schema.decodeUnknownOption(Schema.fromJsonString(SaidSchema));
const SAID_NOTHING: typeof SaidSchema.Type = {};

const text = (value: string | number | undefined): string | null => (typeof value === "string" && value !== "" ? value : null);
const number = (value: string | number | undefined): number | null => (typeof value === "number" ? value : null);

const spansBetween = (db: ControlPlaneSqlite, period: ComponentsPeriod): ReadonlyArray<Execution> =>
  db
    .select({ factoryId: factoryRuns.factory_id, kind: runSpans.stage_kind, status: runSpans.status, parent: runSpans.parent_span_id, durationMs: runSpans.duration_ms, said: runSpans.metadata_json })
    .from(runSpans)
    .innerJoin(factoryRuns, eq(factoryRuns.id, runSpans.run_id))
    .where(and(gte(runSpans.ended_at, iso(period.from)), lt(runSpans.ended_at, iso(period.until)), asked(period)))
    .all()
    .map(({ factoryId, kind, status, parent, durationMs, said }) => {
      const its = Option.getOrElse(readSaid(said), () => SAID_NOTHING);
      return {
        factoryId,
        source: "span" as const,
        within: parent === null ? ("run" as const) : ("step" as const),
        kind,
        program: text(its["program"]) ?? text(its["providerId"]),
        model: text(its["model"]),
        failed: status !== "ok" && status !== "passed",
        cached: its["cached"] === 1,
        retried: (number(its["attempt"]) ?? 1) > 1,
        durationMs,
        waitedMs: number(its["waitedMs"]),
        cause: text(its["errorSignature"]),
      };
    });

/** How an activity ended that says how its work did. One that was called off says nothing of it. */
const ENDED = ["completed", "failed", "timed_out", "cancelled"];
const FAILED = ["failed", "timed_out"];

const activitiesBetween = (db: ControlPlaneSqlite, period: ComponentsPeriod): ReadonlyArray<Execution> =>
  db
    .select({
      factoryId: factoryRuns.factory_id,
      kind: runActivities.activity_kind,
      status: runActivities.status,
      attempt: runActivities.attempt,
      scheduledAt: runActivities.scheduled_at,
      startedAt: runActivities.started_at,
      durationMs: runActivities.duration_ms,
      failure: runActivities.failure_json,
    })
    .from(runActivities)
    .innerJoin(factoryRuns, eq(factoryRuns.id, runActivities.run_id))
    .where(and(inArray(runActivities.status, ENDED), gte(runActivities.completed_at, iso(period.from)), lt(runActivities.completed_at, iso(period.until)), asked(period)))
    .all()
    .map(({ factoryId, kind, status, attempt: tried, scheduledAt, startedAt, durationMs, failure }) => {
      // One that begins the instant it is written down, as an attempt does, says nothing of a wait.
      const waitedMs = startedAt === null ? 0 : Date.parse(startedAt) - Date.parse(scheduledAt);
      return {
        factoryId,
        source: "activity" as const,
        within: "run" as const,
        kind,
        program: null,
        model: null,
        failed: FAILED.includes(status),
        cached: false,
        retried: tried > 1,
        durationMs,
        waitedMs: waitedMs > 0 ? waitedMs : null,
        cause: Option.getOrNull(Option.flatMapNullishOr(decodeFailure(failure), ({ errorSignature }) => errorSignature)),
      };
    });

const payload = (field: string): SQL => sql`json_extract(${factoryEvents.payload_json}, ${`$.${field}`})`;

const TryRows = Schema.Array(Schema.Struct({ runId: Schema.String, factoryId: Schema.String, step: Schema.String, durationMs: Schema.NullOr(Schema.Number), costMillicents: Schema.NullOr(Schema.Number) }));
const BeginRows = Schema.Array(Schema.Struct({ runId: Schema.String, step: Schema.String, resources: Schema.String }));

/** SQLite takes no more values than this in one list. */
const MOST_IDS = 500;

interface StepTry {
  readonly factoryId: string;
  readonly durationMs: number | null;
  readonly costMillicents: number;
  /** What the step takes of its worker. Null when no worker said. */
  readonly resources: ReadonlyArray<string> | null;
}

/** The tries of steps that ended or were stopped between two instants, each with what its step takes of its worker. */
const triesBetween = (db: ControlPlaneSqlite, period: ComponentsPeriod): ReadonlyArray<StepTry> => {
  const { factoryId, workspaceId } = period;
  const whose = and(
    eq(factoryEvents.source, "control-plane"),
    isNotNull(factoryEvents.run_id),
    isNotNull(factoryEvents.stage_id),
    factoryId === undefined ? and(isNotNull(factoryEvents.factory_id), notInArray(factoryEvents.factory_id, [...BUILT_IN_FACTORIES])) : eq(factoryEvents.factory_id, factoryId),
    workspaceId === undefined ? undefined : inArray(factoryEvents.run_id, runsOfWorkspace(db, workspaceId)),
  );
  const ended = Schema.decodeUnknownSync(TryRows)(
    db
      .select({ runId: factoryEvents.run_id, factoryId: factoryEvents.factory_id, step: factoryEvents.stage_id, durationMs: payload("durationMs"), costMillicents: payload("costMillicents") })
      .from(factoryEvents)
      .where(and(inArray(factoryEvents.event_type, ["run_stage_completed", "run_stage_stopped"]), whose, gte(factoryEvents.occurred_at, iso(period.from)), lt(factoryEvents.occurred_at, iso(period.until))))
      .all(),
  );
  const takes = new Map<string, ReadonlyArray<string>>();
  for (const runIds of Arr.chunksOf([...new Set(ended.map(({ runId }) => runId))], MOST_IDS)) {
    const begun = Schema.decodeUnknownSync(BeginRows)(
      db
        .select({ runId: factoryEvents.run_id, step: factoryEvents.stage_id, resources: payload("resources") })
        .from(factoryEvents)
        .where(and(eq(factoryEvents.event_type, "run_stage_started"), inArray(factoryEvents.run_id, runIds), isNotNull(factoryEvents.stage_id), isNotNull(payload("resources"))))
        .all(),
    );
    for (const { runId, step, resources } of begun) takes.set(JSON.stringify([runId, step]), parseStrings(resources));
  }
  return ended.map(({ runId, factoryId: of, step, durationMs, costMillicents }) => ({ factoryId: of, durationMs, costMillicents: costMillicents ?? 0, resources: takes.get(JSON.stringify([runId, step])) ?? null }));
};

const workOf = (executions: ReadonlyArray<Execution>, tries: ReadonlyArray<StepTry>, elapsedMs: number): WorkDone => {
  const known = tries.flatMap(({ resources, durationMs }) => (resources === null ? [] : [{ resources, durationMs }]));
  return {
    gpuMs: known.length === 0 ? null : known.reduce((total, { resources, durationMs }) => total + (resources.includes("gpu") ? (durationMs ?? 0) : 0), 0),
    spentMillicents: tries.reduce((total, { costMillicents }) => total + costMillicents, 0),
    components: componentsOf(executions, elapsedMs),
  };
};

export const makeRunComponents = (db: ControlPlaneSqlite) => ({
  /** How the components of each factory did between two instants, and those of all of them together. */
  between: (period: ComponentsPeriod): Effect.Effect<ComponentsOverTime, ControlPlaneError> =>
    attempt("all", () => {
      const executions = [...spansBetween(db, period), ...activitiesBetween(db, period)];
      const tries = triesBetween(db, period);
      const elapsedMs = Math.min(period.until, period.now) - period.from;
      const factoryIds = [...new Set([...executions, ...tries].map(({ factoryId }) => factoryId))].sort();
      return {
        all: workOf(executions, tries, elapsedMs),
        factories: factoryIds.map((id) => ({ factoryId: id, ...workOf(executions.filter((each) => each.factoryId === id), tries.filter((each) => each.factoryId === id), elapsedMs) })),
      };
    }),
});

export type RunComponents = ReturnType<typeof makeRunComponents>;
