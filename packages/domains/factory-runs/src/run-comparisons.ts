/**
 * Two results side by side, for a reviewer who is not told which is which until they have answered. Which run is
 * on which side is drawn when a comparison is opened, and kept. The answer is one annotation on each of the two
 * runs and decides nothing about them: what becomes of them is decided afterwards, through their reviews.
 */
import { randomInt } from "node:crypto";
import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, ne, not, notInArray, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { type Effect, Schema } from "effect";
import { insertAnnotation } from "@domains/annotations";
import { attempt, ControlPlaneError, type ControlPlaneSqlite, inTransaction, isJsonObject, newId, refuse } from "@factorify/runtime";
import {
  ArtifactSchema,
  type ComparedResult,
  type ComparedRun,
  type Comparison,
  type ComparisonOutcome,
  type Contest,
  type Preference,
  type Remarks,
  type Side,
} from "@factorify/sdk/protocol";
import { runAiPassed } from "./control-plane-runs";
import { withOwnAttachments } from "./run-artifacts";
import { type FactoryRunRow, findRunRow, PASSED_UNJUDGED } from "./run-list";
import { findRunUnderReview, type RunUnderReview, waitingGate } from "./run-reviews";
import { isMade, isTerminalRunStatus, TERMINAL_RUN_STATUSES } from "./run-status";
import { madeWith } from "./run-version-pin";
import { inWorkspace } from "./run-workspace";
import { approvalGates, factoryRuns, runComparisons } from "./schema";

type ComparisonRow = typeof runComparisons.$inferSelect;

const findComparison = (db: ControlPlaneSqlite, id: string): ComparisonRow | undefined => db.select().from(runComparisons).where(eq(runComparisons.id, id)).get();

/** Whether these two were put side by side, whichever side each was on. */
const isPairOf = (one: string | typeof factoryRuns.id, other: string) => {
  const { a_run_id: a, b_run_id: b } = runComparisons;
  return or(and(eq(a, one), eq(b, other)), and(eq(a, other), eq(b, one)));
};

/** Whether a run is still as it was when it had made this many attempts: it makes nothing more without another. */
const isAsCompared = (run: FactoryRunRow, attempts: number | null): boolean => isMade(run) && run.attempts === attempts;

/** Why a comparison that waits for its answer cannot get one any more. It names neither run, nor which side it is about. */
const whyNotJudged = (db: ControlPlaneSqlite, row: ComparisonRow): ControlPlaneError | undefined => {
  const [a, b] = [findRunRow(db, row.a_run_id), findRunRow(db, row.b_run_id)];
  return row.better !== null || !a || !b || (isAsCompared(a, row.a_attempts) && isAsCompared(b, row.b_attempts))
    ? undefined
    : refuse("conflict", "One of these two has gone on since they were put side by side. Compare them again, as they are now");
};

/** The comparison of two runs that waits for its answer, or a new one with the sides drawn by lot. */
const openComparison = (
  db: ControlPlaneSqlite,
  [runId, withRunId]: readonly [string, string],
  at: string,
): { readonly id: string; readonly created: boolean } | ControlPlaneError => {
  if (runId === withRunId) return refuse("bad_request", `Run ${runId} cannot be compared with itself`);
  const [one, other] = [findRunRow(db, runId), findRunRow(db, withRunId)];
  if (!one || !other) return refuse("not_found", `Run ${one ? withRunId : runId} not found`);
  if (one.factory_id !== other.factory_id) return refuse("bad_request", `Run ${runId} belongs to factory ${one.factory_id} and run ${withRunId} to ${other.factory_id}. Compare two runs of one factory`);
  if (one.workspace_id !== other.workspace_id) {
    const place = ({ workspace_id }: FactoryRunRow) => (workspace_id === null ? "no workspace" : `workspace ${workspace_id}`);
    return refuse("bad_request", `Run ${runId} belongs to ${place(one)} and run ${withRunId} to ${place(other)}. Compare two runs of one workspace`);
  }
  const unfinished = [one, other].find((run) => !isMade(run));
  if (unfinished) return refuse("conflict", `Run ${unfinished.id} is ${unfinished.status}, so there is nothing to compare yet`);
  const unanswered = db.select().from(runComparisons).where(and(isNull(runComparisons.better), isPairOf(runId, withRunId))).all();
  const waits = unanswered.find((row) => !whyNotJudged(db, row));
  if (waits) return { id: waits.id, created: false };
  const id = newId("cmp");
  const before = unanswered.at(-1);
  // Each keeps its side, because a reviewer may have written about A and B already.
  const [a, b] = (before ? before.a_run_id === runId : randomInt(2) === 0) ? [one, other] : [other, one];
  db.insert(runComparisons).values({ id, factory_id: one.factory_id, a_run_id: a.id, b_run_id: b.id, a_attempts: a.attempts, b_attempts: b.attempts, created_at: at }).run();
  return { id, created: true };
};

const isArtifact = Schema.is(ArtifactSchema);

/** A value without what names a file or the run it is from; nothing when there is no more to it. */
const unmarked = (value: Schema.Json, runId: string): ReadonlyArray<Schema.Json> => {
  if (typeof value === "string") return /^(file|r2):\/\//.test(value) ? [] : [value.replaceAll(runId, "…")];
  if (typeof value !== "object" || value === null) return value === null ? [] : [value];
  if (isArtifact(value)) return [];
  if (!isJsonObject(value)) {
    const items = Object.values(value).flatMap((item) => unmarked(item, runId));
    return items.length > 0 ? [items] : [];
  }
  const fields = Object.entries(value).flatMap(([name, item]) => unmarked(item, runId).map((kept) => [name, kept] as const));
  return fields.length > 0 ? [Object.fromEntries(fields)] : [];
};

/** What a reviewer sees of one side before they answer. */
const resultOn = (comparisonId: string, side: Side, { main, run, show, steps }: RunUnderReview): ComparedResult => {
  const name = side.toUpperCase();
  const [shown = null] = unmarked(show, run.id);
  const [made = null] = main.length > 0 ? [] : unmarked(steps.filter(({ kind, error }) => kind !== "eval" && error === null).at(-1)?.value ?? null, run.id);
  return {
    files: main.map(({ mimeType }, index) => ({
      name: main.length > 1 ? `${name} ${index + 1}` : name,
      url: `/v1/comparisons/${encodeURIComponent(comparisonId)}/files/${side}/${index + 1}`,
      mimeType,
    })),
    show: shown ?? made,
  };
};

/** Where two values are the same, and each place where they are not. */
const weigh = (name: string, a: Schema.Json, b: Schema.Json): { readonly same: ReadonlyArray<Schema.Json>; readonly differences: ComparisonOutcome["differences"] } => {
  if (JSON.stringify(a) === JSON.stringify(b)) return { same: [a], differences: [] };
  if (!isJsonObject(a) || !isJsonObject(b)) return { same: [], differences: [{ name, a, b }] };
  const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => ({ key, ...weigh(`${name}.${key}`, a[key] ?? null, b[key] ?? null) }));
  const same = fields.flatMap(({ key, same: values }) => values.map((value) => [key, value] as const));
  return { same: same.length > 0 ? [Object.fromEntries(same)] : [], differences: fields.flatMap(({ differences }) => differences) };
};

const comparedRun = (db: ControlPlaneSqlite, run: FactoryRunRow, wentOn: boolean): ComparedRun => ({
  id: run.id,
  status: run.status,
  ended: isTerminalRunStatus(run.status),
  armId: run.arm_id,
  version: madeWith(run.manifest_json).version,
  score: run.rubric_score,
  costMillicents: run.cost_millicents,
  createdAt: run.created_at,
  approvalId: wentOn ? null : (waitingGate(db, run.id)?.id ?? null),
  verdict: run.human_verdict,
  wentOn,
});

/** A run that waits for a person, at the review `gateId` or at any. */
const waitsForReview = (db: ControlPlaneSqlite, gateId?: string): SQL =>
  exists(
    db
      .select({ id: approvalGates.id })
      .from(approvalGates)
      .where(and(eq(approvalGates.run_id, factoryRuns.id), eq(approvalGates.status, "pending"), gateId === undefined ? undefined : eq(approvalGates.gate_id, gateId))),
  );

const countRuns = (db: ControlPlaneSqlite, ...conditions: ReadonlyArray<SQL | undefined>): number =>
  db.$count(factoryRuns, and(...conditions)).sync();

/** Which side was which run, what each was made with and what the reviewer said; null until they have answered. */
const outcomeOf = (db: ControlPlaneSqlite, { better, reviewer, answered_at, a_attempts, b_attempts }: ComparisonRow, a: FactoryRunRow, b: FactoryRunRow, asked: ComparisonOutcome["differences"]): ComparisonOutcome | null => {
  if (better === null || reviewer === null || answered_at === null) return null;
  return {
    better,
    reviewer,
    answeredAt: answered_at,
    a: comparedRun(db, a, !isAsCompared(a, a_attempts)),
    b: comparedRun(db, b, !isAsCompared(b, b_attempts)),
    differences: [...asked, ...weigh("settings", madeWith(a.manifest_json).settings, madeWith(b.manifest_json).settings).differences],
    toJudge: countRuns(
      db,
      eq(factoryRuns.factory_id, a.factory_id),
      inWorkspace(a.workspace_id),
      inArray(factoryRuns.title, [a.title, b.title]),
      notInArray(factoryRuns.id, [a.id, b.id]),
      or(PASSED_UNJUDGED, waitsForReview(db)),
    ),
  };
};

/** What the runs domain knows of a comparison. The settings of the factory's review page go with it. */
type ComparedRuns = Omit<Comparison, "settings">;

const readComparison = (db: ControlPlaneSqlite, id: string): ComparedRuns | ControlPlaneError | undefined => {
  const row = findComparison(db, id);
  const [a, b] = row ? [findRunUnderReview(db, row.a_run_id), findRunUnderReview(db, row.b_run_id)] : [];
  const [runA, runB] = row ? [findRunRow(db, row.a_run_id), findRunRow(db, row.b_run_id)] : [];
  if (!row || !a || !b || !runA || !runB) return undefined;
  const refused = whyNotJudged(db, row);
  if (refused) return refused;
  const asked = weigh("input", a.run.input, b.run.input);
  return {
    id,
    factoryId: row.factory_id,
    title: runA.title === runB.title ? runA.title : null,
    page: a.page === b.page ? a.page : null,
    input: asked.same[0] ?? null,
    a: resultOn(id, "a", a),
    b: resultOn(id, "b", b),
    outcome: outcomeOf(db, row, runA, runB, asked.differences),
  };
};

const runOn = (row: ComparisonRow, side: Side): string => (side === "a" ? row.a_run_id : row.b_run_id);

const findFile = (db: ControlPlaneSqlite, id: string, side: Side, n: number): { readonly runId: string; readonly filename: string } | ControlPlaneError => {
  const row = findComparison(db, id);
  const refused = row && whyNotJudged(db, row);
  if (refused) return refused;
  const filename = row && findRunUnderReview(db, runOn(row, side))?.main[n - 1]?.name;
  return row && filename !== undefined ? { runId: runOn(row, side), filename } : refuse("not_found", `Comparison ${id} has no file ${side}/${n}`);
};

/** Which of the two a reviewer finds better, and what they say of each. */
interface ComparisonAnswer {
  readonly id: string;
  readonly better: Preference;
  readonly a?: Remarks | undefined;
  readonly b?: Remarks | undefined;
  readonly reviewer: string;
}

/** What an answer said of one of the two runs. */
interface SaidOfRun {
  readonly side: Side;
  readonly runId: string;
  readonly factoryId: string;
  readonly verdict: "better" | "worse" | "same";
}

const answerComparison = (db: ControlPlaneSqlite, { id, better, reviewer, ...said }: ComparisonAnswer, at: string): ReadonlyArray<SaidOfRun> | ControlPlaneError => {
  const row = findComparison(db, id);
  if (!row) return refuse("not_found", `Comparison ${id} not found`);
  if (row.better !== null) return refuse("conflict", `Comparison ${id} was answered already, by ${row.reviewer ?? "somebody"}`);
  const refused = whyNotJudged(db, row);
  if (refused) return refused;
  // The refusal names the side and not its run, which the reviewer has yet to be told.
  const [ofA, ofB] = [withOwnAttachments(db, row.a_run_id, said.a ?? {}), withOwnAttachments(db, row.b_run_id, said.b ?? {})];
  if (ofA instanceof ControlPlaneError) return refuse("bad_request", "What is attached to side a is no picture or film of its run");
  if (ofB instanceof ControlPlaneError) return refuse("bad_request", "What is attached to side b is no picture or film of its run");
  const remarks = { a: ofA, b: ofB };
  db.update(runComparisons).set({ better, reviewer, answered_at: at }).where(eq(runComparisons.id, id)).run();
  return (["a", "b"] as const).map((side) => {
    const runId = runOn(row, side);
    const verdict = better === "same" ? "same" : better === side ? "better" : "worse";
    const factoryId = row.factory_id;
    insertAnnotation(db, { ...remarks[side], runId, factoryId, verdict, reviewer, review: waitingGate(db, runId)?.gate_id, comparison: id, aiPassed: runAiPassed(db, runId), createdAt: at });
    return { side, runId, factoryId, verdict };
  });
};

/** Other results of a run's title. */
interface OtherResults {
  /** The one to compare it with: at the same point, and not compared with it before. */
  readonly compareWith: string | null;
  /** How many are still on their way there. */
  readonly stillMaking: number;
}

const findOthers = (db: ControlPlaneSqlite, runId: string): OtherResults => {
  const run = findRunRow(db, runId);
  if (!run) return { compareWith: null, stillMaking: 0 };
  const gate = waitingGate(db, runId);
  // Neither waits nor passed unjudged: nothing is at the same point.
  const isUnjudged = countRuns(db, eq(factoryRuns.id, runId), PASSED_UNJUDGED) > 0;
  const atSamePoint = gate ? waitsForReview(db, gate.gate_id) : isUnjudged ? PASSED_UNJUDGED : sql`0`;
  // Of its own workspace only: a reviewer of one is shown nothing of another's.
  const ofTitle = and(eq(factoryRuns.factory_id, run.factory_id), inWorkspace(run.workspace_id), eq(factoryRuns.title, run.title), ne(factoryRuns.id, runId));
  const compared = db
    .select({ id: runComparisons.id })
    .from(runComparisons)
    .where(and(isNotNull(runComparisons.better), isPairOf(factoryRuns.id, runId)));
  const partner = db
    .select({ id: factoryRuns.id })
    .from(factoryRuns)
    .where(and(ofTitle, atSamePoint, not(exists(compared))))
    // One that was given the same input comes first.
    .orderBy(desc(eq(factoryRuns.input_sha256, run.input_sha256)), asc(factoryRuns.created_at), asc(factoryRuns.id))
    .limit(1)
    .get();
  return { compareWith: partner?.id ?? null, stillMaking: countRuns(db, ofTitle, notInArray(factoryRuns.status, [...TERMINAL_RUN_STATUSES]), not(atSamePoint)) };
};

/**
 * How likely a count at least this uneven is when there is no difference at all: the sign test, which leaves out
 * the answers that saw none.
 */
export const chanceOf = (wins: number, losses: number): number => {
  const met = wins + losses;
  let tail = 0;
  // The logarithm of "exactly k of them": large counts would run out of digits.
  let log = -met * Math.LN2;
  for (let k = met; k >= Math.max(wins, losses); k--) {
    tail += Math.exp(log);
    log += Math.log(k / (met - k + 1));
  }
  return Math.min(1, 2 * tail);
};

/** The version of its factory that a run was made with, or "" when it does not say, or cannot be read. */
const versionIn = (manifestJson: SQLWrapper) => sql`COALESCE(IIF(json_valid(${manifestJson}), json_extract(${manifestJson}, '$.factoryVersion'), NULL), '')`.mapWith(String);

const countContests = (db: ControlPlaneSqlite, factoryId: string | undefined): ReadonlyArray<Contest> => {
  const [runA, runB] = [alias(factoryRuns, "a"), alias(factoryRuns, "b")];
  const met = db
    .select({
      factory_id: runComparisons.factory_id,
      better: runComparisons.better,
      a_arm: runA.arm_id,
      b_arm: runB.arm_id,
      a_version: versionIn(runA.manifest_json),
      b_version: versionIn(runB.manifest_json),
    })
    .from(runComparisons)
    .innerJoin(runA, eq(runA.id, runComparisons.a_run_id))
    .innerJoin(runB, eq(runB.id, runComparisons.b_run_id))
    .where(and(isNotNull(runComparisons.better), factoryId === undefined ? undefined : eq(runComparisons.factory_id, factoryId)))
    .all();
  const contests = new Map<string, Omit<Contest, "chance">>();
  for (const { factory_id, better, a_arm, b_arm, a_version, b_version } of met) {
    for (const [by, a, b] of [["arm", a_arm, b_arm], ["version", a_version, b_version]] as const) {
      if (a === "" || b === "" || a === b) continue;
      const [one, other] = a < b ? [a, b] : [b, a];
      const key = JSON.stringify([factory_id, by, one, other]);
      const count = contests.get(key) ?? { factoryId: factory_id, by, one, other, oneBetter: 0, otherBetter: 0, same: 0 };
      const preferred = better === "same" ? null : better === "a" ? a : b;
      const won = preferred === null ? "same" : preferred === one ? "oneBetter" : "otherBetter";
      contests.set(key, { ...count, [won]: count[won] + 1 });
    }
  }
  const metOften = ({ oneBetter, otherBetter, same }: Omit<Contest, "chance">) => oneBetter + otherBetter + same;
  return [...contests.values()]
    .map((contest) => (contest.oneBetter >= contest.otherBetter ? contest : { ...contest, one: contest.other, other: contest.one, oneBetter: contest.otherBetter, otherBetter: contest.oneBetter }))
    .map((contest) => ({ ...contest, chance: chanceOf(contest.oneBetter, contest.otherBetter) }))
    .sort((x, y) => x.factoryId.localeCompare(y.factoryId) || x.by.localeCompare(y.by) || metOften(y) - metOften(x) || x.one.localeCompare(y.one));
};

/** The service behind comparing runs, on the control-plane database. */
export const makeRunComparisons = (db: ControlPlaneSqlite) => ({
  /**
   * Put two runs side by side, or find where they are already and wait for an answer. `not_found` for an unknown
   * run, `bad_request` for one run twice, two factories or two workspaces, and `conflict` for a run that is still being made.
   */
  open: ({ runId, withRunId }: { readonly runId: string; readonly withRunId: string }): Effect.Effect<{ readonly id: string; readonly created: boolean }, ControlPlaneError> =>
    inTransaction(db, (tx) => openComparison(tx, [runId, withRunId], new Date().toISOString())),

  /** What a reviewer may see of a comparison, or undefined when there is none. `conflict` when it waits for an answer and one of the two has gone on. */
  get: (id: string): Effect.Effect<ComparedRuns | undefined, ControlPlaneError> => inTransaction(db, (tx) => readComparison(tx, id), "deferred"),

  /** Keep a reviewer's answer. `conflict` when there is one already, or one of the two has gone on since they were put side by side. */
  answer: (answer: ComparisonAnswer): Effect.Effect<ReadonlyArray<SaidOfRun>, ControlPlaneError> =>
    inTransaction(db, (tx) => answerComparison(tx, answer, new Date().toISOString())),

  /** The file behind an address that a comparison gives, counted from 1. */
  file: (id: string, side: Side, n: number): Effect.Effect<{ readonly runId: string; readonly filename: string }, ControlPlaneError> =>
    inTransaction(db, (tx) => findFile(tx, id, side, n), "deferred"),

  /** What else there is of a run's title. */
  others: (runId: string): Effect.Effect<OtherResults, ControlPlaneError> => inTransaction(db, (tx) => findOthers(tx, runId), "deferred"),

  /** How often each of two arms, and each of two versions, was preferred over the other. */
  contests: (factoryId?: string): Effect.Effect<ReadonlyArray<Contest>, ControlPlaneError> => attempt("tx", () => countContests(db, factoryId)),
});

export type RunComparisons = ReturnType<typeof makeRunComparisons>;
