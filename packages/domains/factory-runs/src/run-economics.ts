/**
 * What the runs of a factory cost, by what came of the work (INV-DUR-075). The money is the ledger's alone. How each run
 * ended says where it belongs, and so do the events of its steps, which outlive the journal: they tell the tries whose work
 * stands from those that were done again. Nothing of it is kept, for a run that has ended can still be reopened, judged
 * and billed.
 */
import { and, asc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { Array as Arr, Effect, Schema } from "effect";
import {
  type Cost,
  costOfNote,
  costOfTry,
  CostSum,
  type EndedRun,
  type Ending,
  linesOf,
  LinesSum,
  type RunCost,
  type Totals,
  totalsOf,
  TotalsSum,
  usageOfRuns,
  within,
} from "@domains/spend";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, parseStrings } from "@factorify/runtime";
import { isNote, stepOfEntry } from "@factorify/sdk/protocol";
import { eventTypeInRun } from "./factory-event-log";
import { countedArmSql } from "./fallback-arms";
import type { FactoryEventType } from "./instrumentation-schema";
import { entryKey } from "./run-entries";
import { billedOfRuns } from "./run-spend";
import { isTerminalRunStatus, type TerminalRunStatus } from "./run-status";
import { askedWorkspace } from "./run-workspace";
import { approvalGates, factoryRuns, runClosings } from "./schema";

const MEMBER = {
  id: factoryRuns.id,
  factory_id: factoryRuns.factory_id,
  arm_id: countedArmSql,
  status: factoryRuns.status,
  human_verdict: factoryRuns.human_verdict,
  parent_run_id: factoryRuns.parent_run_id,
  parent_stage_id: factoryRuns.parent_stage_id,
  created_at: factoryRuns.created_at,
};
type Member = Pick<typeof factoryRuns.$inferSelect, keyof typeof MEMBER>;

/** The events that say what became of the steps of a run, and of the runs that it started. */
const EVENTS = [
  "run_claimed",
  "run_stage_started",
  "run_stage_completed",
  "run_stage_stopped",
  "run_reset",
  "run_transitioned",
  "child_workflow_started",
  "child_workflow_completed",
  "child_workflow_failed",
] as const satisfies ReadonlyArray<FactoryEventType>;

const EventRows = Schema.Array(
  Schema.Struct({
    runId: Schema.String,
    type: Schema.Literals(EVENTS),
    step: Schema.NullOr(Schema.String),
    at: Schema.String,
    attempt: Schema.NullOr(Schema.Number),
    ok: Schema.NullOr(Schema.Number),
    /** 1 when the worker said what the step needs. Only one that does also says what a step used. */
    saysNeeds: Schema.Number,
    /** The journal keys of the work that was thrown away, as JSON. */
    thrownAway: Schema.NullOr(Schema.String),
    childRunId: Schema.NullOr(Schema.String),
  }),
);
type EventRow = (typeof EventRows.Type)[number];

const keysThrownAway = ({ thrownAway }: EventRow): ReadonlyArray<string> => parseStrings(thrownAway);

/** These events of these runs, in the order they were written. Not those that a program outside reported. */
const eventsOf = (db: ControlPlaneSqlite, runIds: ReadonlyArray<string>): ReadonlyArray<EventRow> =>
  Schema.decodeUnknownSync(EventRows)(
    db.all(sql`SELECT run_id AS runId, event_type AS type, stage_id AS step, occurred_at AS at,
        json_extract(payload_json, '$.attempt') AS attempt, json_extract(payload_json, '$.ok') AS ok,
        json_extract(payload_json, '$.needs') IS NOT NULL AS saysNeeds,
        json_extract(payload_json, '$.invalidatedJournalKeys') AS thrownAway, json_extract(payload_json, '$.childRunId') AS childRunId
      FROM factory_events
      WHERE run_id IN ${runIds} AND source = 'control-plane' AND ${eventTypeInRun} IN ${EVENTS}
        AND (event_type <> 'run_transitioned' OR thrownAway IS NOT NULL)
      ORDER BY rowid`),
  );

const byRun = <A extends { readonly runId: string }>(rows: ReadonlyArray<A>): ((runId: string) => ReadonlyArray<A>) => {
  const groups = Arr.groupBy(rows, ({ runId }) => runId);
  return (runId) => groups[runId] ?? [];
};

type BilledRow = ReturnType<typeof billedOfRuns>[number];
type UsageRow = ReturnType<typeof usageOfRuns>[number];

/** What is known of one try of a step, or of a note that it made. */
interface KnownTry {
  readonly attempt: number;
  readonly step: string;
  begun: boolean;
  saysNeeds: boolean;
  /** Whether it finished well. Undefined when nobody said that it finished. */
  ok: boolean | undefined;
  stopped: boolean;
  billed: number | undefined;
  readonly usage: Array<UsageRow>;
}

/** What a run cost, by whether the work still stands. */
const costOf = (
  runId: string,
  { events, billed, usage }: { readonly events: ReadonlyArray<EventRow>; readonly billed: ReadonlyArray<BilledRow>; readonly usage: ReadonlyArray<UsageRow> },
): RunCost => {
  const tries = new Map<string, KnownTry>();
  const tryOf = (attempt: number, step: string): KnownTry => {
    const key = `${attempt} ${step}`;
    const known = tries.get(key) ?? { attempt, step, begun: false, saysNeeds: false, ok: undefined, stopped: false, billed: undefined, usage: [] };
    tries.set(key, known);
    return known;
  };
  let claimed: number | undefined;
  const lastBegun = new Map<string, number>();
  const thrownAway: Array<{ readonly attempts: number; readonly keys: ReadonlySet<string>; readonly byReview: boolean }> = [];
  for (const event of events) {
    const { step } = event;
    // Older ones do not say which attempt they are of. The end of a step can come when the run is already in the next one.
    const begun = event.type === "run_stage_started" || step === null ? undefined : lastBegun.get(step);
    const attempts = event.attempt ?? begun ?? claimed;
    if (attempts === undefined) continue;
    if (event.type === "run_claimed") claimed = attempts;
    if (event.thrownAway !== null) thrownAway.push({ attempts, keys: new Set(keysThrownAway(event)), byReview: event.type === "run_transitioned" });
    if (step === null) continue;
    switch (event.type) {
      case "run_stage_started": {
        const known = tryOf(attempts, step);
        known.begun = true;
        known.saysNeeds = event.saysNeeds === 1;
        lastBegun.set(step, attempts);
        break;
      }
      case "run_stage_completed":
        tryOf(attempts, step).ok = event.ok === 1;
        break;
      case "run_stage_stopped":
        tryOf(attempts, step).stopped = true;
        break;
      default:
    }
  }
  const stands: Array<Cost> = [];
  const redone: Array<Cost> = [];
  for (const { stage, millicents } of billed) {
    if (stage) tryOf(stage.attempt, stage.stageId).billed = millicents;
    // What was paid counts, also when nothing says what for.
    else stands.push(costOfNote(millicents));
  }
  for (const row of usage) tryOf(row.attempt, row.step).usage.push(row);

  const known = [...tries.values()];
  /**
   * Whether a note is of what its step has bought anew since. The notes of a step outlive it, so that one which failed goes
   * on with what it had paid for. One that is sent back, or that had finished well, is asked for new work: if it buys
   * something then, it uses nothing of what it had.
   */
  const isBoughtAnew = ({ attempt: of, step: note }: KnownTry): boolean => {
    const step = stepOfEntry(note);
    return thrownAway.some(
      ({ attempts, keys, byReview }) =>
        of <= attempts &&
        keys.has(entryKey(runId, step)) &&
        (byReview || known.some((its) => its.step === step && its.ok === true && its.attempt >= of && its.attempt <= attempts)) &&
        known.some((its) => isNote(its.step) && stepOfEntry(its.step) === step && its.attempt > attempts),
    );
  };

  // The last good try of each step, whose work stands. Older events do not always say that the work before was thrown away.
  const lastGood = new Map<string, number>();
  for (const each of known) {
    const { attempt: of, step, begun, ok, stopped } = each;
    const isSentBack = thrownAway.some(({ attempts, keys }) => of <= attempts && keys.has(entryKey(runId, step))) || (isNote(step) && isBoughtAnew(each));
    // A try of which no event is left is taken to have finished well.
    if (!isSentBack && (ok ?? !(begun || stopped))) lastGood.set(step, Math.max(of, lastGood.get(step) ?? of));
  }
  for (const { attempt: of, step, saysNeeds, ok, stopped, billed: paid, usage: used } of known) {
    const place = lastGood.get(step) === of ? stands : redone;
    if (!isNote(step)) place.push(costOfTry({ billed: paid, usage: used, told: saysNeeds && (ok !== undefined || stopped || paid !== undefined || used.length > 0) }));
    else if (paid !== undefined) place.push(costOfNote(paid));
  }
  return { stands: CostSum.combineAll(stands), redone: CostSum.combineAll(redone) };
};

/**
 * Whether the run that asked for this one was sent back past it later, so that its work was done anew by another. One that
 * the run goes on with ends once more after that, and so stands.
 */
const isReplaced = ({ id, parent_run_id: parentId, parent_stage_id: stage, created_at: createdAt }: Member, ofParent: ReadonlyArray<EventRow>): boolean => {
  if (parentId === null || stage === null) return false;
  const last = ofParent.map(({ childRunId }) => childRunId).lastIndexOf(id);
  const since = last === -1 ? ofParent.filter(({ at }) => at >= createdAt) : ofParent.slice(last + 1);
  return since.some((event) => keysThrownAway(event).includes(entryKey(parentId, stage)));
};

const ENDINGS = {
  passed: "good",
  failed: "scrap",
  rejected: "scrap",
  timed_out: "scrap",
  cancelled: "stopped",
  terminated: "stopped",
} as const satisfies Readonly<Record<TerminalRunStatus, Ending>>;

const endingOf = (run: Member, ofParent: () => ReadonlyArray<EventRow>): Ending => {
  if (!isTerminalRunStatus(run.status)) return "open";
  const ending = ENDINGS[run.status];
  if (ending !== "good") return ending;
  return run.human_verdict === "bad" ? "scrap" : isReplaced(run, ofParent()) ? "replaced" : "good";
};

type CountedRun = Member & EndedRun;

/** These runs with what each of them came to and cost by itself. */
const counted = (db: ControlPlaneSqlite, runs: ReadonlyArray<Member>): ReadonlyArray<CountedRun> => {
  const ids = runs.map(({ id }) => id);
  const events = byRun(eventsOf(db, [...new Set([...ids, ...runs.flatMap(({ parent_run_id }) => parent_run_id ?? [])])]));
  const billed = byRun(billedOfRuns(db, ids));
  const usage = byRun(usageOfRuns(db, ids));
  const closings = byRun(
    db
      .select({ runId: runClosings.run_id, approvedBy: runClosings.approved_by, units: runClosings.units })
      .from(runClosings)
      .where(inArray(runClosings.run_id, ids))
      .orderBy(asc(runClosings.closing))
      .all(),
  );
  // A run that ended before its closings were kept says no more than that somebody or something approved a review of it.
  const unkept = runs.flatMap(({ id, status }) => (status === "passed" && closings(id).length === 0 ? [id] : []));
  const approved = new Set(
    unkept.length === 0
      ? []
      : db
          .selectDistinct({ runId: approvalGates.run_id })
          .from(approvalGates)
          .where(and(inArray(approvalGates.run_id, unkept), eq(approvalGates.decision, "approved")))
          .all()
          .map(({ runId }) => runId),
  );
  return runs.map((run) => {
    const { id, parent_run_id: parentId, human_verdict: verdict } = run;
    const closing = closings(id).at(-1);
    return {
      ...run,
      ending: endingOf(run, () => (parentId === null ? [] : events(parentId))),
      cost: costOf(id, { events: events(id), billed: billed(id), usage: usage(id) }),
      units: closing?.units ?? 1,
      approvedBy: verdict === "good" ? "person" : (closing?.approvedBy ?? (approved.has(id) ? "rule" : "no_review")),
    };
  });
};

/** The runs of the factory that no other run of it is above, each with what it cost together with every run below it. */
const rolledUp = (runs: ReadonlyArray<CountedRun>, factoryId: string): ReadonlyArray<{ readonly top: CountedRun; readonly totals: Totals }> => {
  const ids = new Set(runs.map(({ id }) => id));
  const below = byRun(runs.flatMap((child) => (child.parent_run_id === null ? [] : [{ runId: child.parent_run_id, child }])));
  const topsFrom = (run: CountedRun): ReadonlyArray<CountedRun> => (run.factory_id === factoryId ? [run] : below(run.id).flatMap(({ child }) => topsFrom(child)));
  const linesFrom = (run: CountedRun, ending: Ending): Totals["lines"] =>
    LinesSum.combineAll([linesOf(ending, run.cost), ...below(run.id).map(({ child }) => linesFrom(child, within(ending, child.ending)))]);
  return runs
    .filter(({ parent_run_id: parentId }) => parentId === null || !ids.has(parentId))
    .flatMap(topsFrom)
    .map((top) => ({ top, totals: { ...totalsOf(top), lines: linesFrom(top, top.ending) } }));
};

interface AskedRuns {
  readonly factoryId: string;
  /** Every name that the runs may have for their arm. Runs of any arm when it is left out. */
  readonly armRefs?: ReadonlyArray<string> | undefined;
  /** Runs that started at this instant or later. */
  readonly from?: string | undefined;
  /** And before this one. */
  readonly until?: string | undefined;
  /** Only the runs of this workspace: none of another, and none that belongs to none. */
  readonly workspaceId?: string | undefined;
}

/** Read at a time, so that a long history holds nobody else up. */
const TREES_PER_READ = 100;
const RUNS_PER_READ = 200;

/**
 * What runs of a factory cost and made. `own` has each of them by itself, so that over all of them it is what the ledger
 * holds of the factory. `byArm` has only those that no other run of the factory started, each with every run below it,
 * by the name that the run has for its arm.
 */
export const readEconomics = (
  db: ControlPlaneSqlite,
  { factoryId, armRefs, from, until, workspaceId }: AskedRuns,
): Effect.Effect<{ readonly own: Totals; readonly byArm: ReadonlyMap<string, Totals> }, ControlPlaneError> =>
  Effect.gen(function* () {
    const asked = yield* attempt("all", () =>
      db
        .select({ id: factoryRuns.id, root: sql`COALESCE(${factoryRuns.root_run_id}, ${factoryRuns.id})`.mapWith(String) })
        .from(factoryRuns)
        .where(
          and(
            eq(factoryRuns.factory_id, factoryId),
            from === undefined ? undefined : gte(factoryRuns.created_at, from),
            until === undefined ? undefined : lt(factoryRuns.created_at, until),
            armRefs === undefined ? undefined : inArray(countedArmSql, [...armRefs]),
            askedWorkspace(workspaceId),
          ),
        )
        .all(),
    );
    const isAsked = new Set(asked.map(({ id }) => id));
    let own = TotalsSum.initialValue;
    const byArm = new Map<string, Totals>();
    for (const roots of Arr.chunksOf([...new Set(asked.map(({ root }) => root))], TREES_PER_READ)) {
      const members = yield* attempt("all", () => db.select(MEMBER).from(factoryRuns).where(or(inArray(factoryRuns.id, roots), inArray(factoryRuns.root_run_id, roots))).all());
      const runs: Array<CountedRun> = [];
      for (const some of Arr.chunksOf(members, RUNS_PER_READ)) {
        runs.push(...(yield* attempt("all", () => counted(db, some))));
        yield* Effect.yieldNow;
      }
      own = TotalsSum.combineAll([own, ...runs.filter(({ id }) => isAsked.has(id)).map(totalsOf)]);
      for (const { top, totals } of rolledUp(runs, factoryId)) {
        if (isAsked.has(top.id)) byArm.set(top.arm_id, TotalsSum.combine(byArm.get(top.arm_id) ?? TotalsSum.initialValue, totals));
      }
    }
    return { own, byArm };
  });
