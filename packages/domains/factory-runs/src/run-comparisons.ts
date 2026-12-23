/**
 * Two results side by side, for a reviewer who is not told which is which until they have answered. Which run is
 * on which side is drawn when a comparison is opened, and kept. The answer is one annotation on each of the two
 * runs and decides nothing about them: what becomes of them is decided afterwards, through their reviews.
 */
import { randomInt } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import { insertAnnotation } from "@factorify/annotations";
import { type ControlPlaneSqlite, newId, sqliteAttempt } from "@factorify/runtime";
import {
  ArtifactSchema,
  type ComparedResult,
  type ComparedRun,
  type Comparison,
  type ComparisonOutcome,
  type Contest,
  type Preference,
  PreferenceSchema,
  type Remarks,
  type Side,
} from "@factorify/sdk/protocol";
import { runAiPassed } from "./control-plane-runs";
import { DurableWorkflowError } from "./durable-workflow-error";
import { findRunUnderReview, type RunUnderReview, waitingGate } from "./run-reviews";
import { isTerminalRunStatus, TERMINAL_RUN_STATUSES } from "./run-state-machine";
import { approvalGates, runComparisons } from "./schema";

type ComparisonRow = typeof runComparisons.$inferSelect;

const refusal = (code: DurableWorkflowError["code"], message: string) => new DurableWorkflowError({ code, message });

const RunRows = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    factory_id: Schema.String,
    arm_id: Schema.String,
    title: Schema.String,
    status: Schema.String,
    input_sha256: Schema.String,
    manifest_json: Schema.String,
    rubric_score: Schema.NullOr(Schema.Number),
    cost_millicents: Schema.Number,
    human_verdict: Schema.NullOr(Schema.String),
    created_at: Schema.String,
  }),
);
type RunRow = (typeof RunRows.Type)[number];

const findRun = (db: ControlPlaneSqlite, runId: string): RunRow | undefined =>
  Schema.decodeUnknownSync(RunRows)(
    db.all(sql`SELECT id, factory_id, arm_id, title, status, input_sha256, manifest_json, rubric_score, cost_millicents, human_verdict, created_at
      FROM factory_runs WHERE id = ${runId}`),
  )[0];

/** What a run was made with: its arm's settings, and the version of its factory. */
const decodeMadeWith = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ config: Schema.optional(Schema.JsonObject), factoryVersion: Schema.optional(Schema.String) })),
);

const findComparison = (db: ControlPlaneSqlite, id: string): ComparisonRow | undefined => db.select().from(runComparisons).where(eq(runComparisons.id, id)).get();

/** SQL for "these two were put side by side", whichever side each was on. */
const isPairOf = (one: ReturnType<typeof sql>, other: ReturnType<typeof sql>) =>
  sql`((a_run_id = ${one} AND b_run_id = ${other}) OR (a_run_id = ${other} AND b_run_id = ${one}))`;

/** The comparison of two runs that waits for its answer, or a new one with the sides drawn by lot. */
const openComparison = (
  db: ControlPlaneSqlite,
  [runId, withRunId]: readonly [string, string],
  at: string,
): { readonly id: string; readonly created: boolean } | DurableWorkflowError => {
  if (runId === withRunId) return refusal("bad_request", `Run ${runId} cannot be compared with itself`);
  const [one, other] = [findRun(db, runId), findRun(db, withRunId)];
  if (!one || !other) return refusal("not_found", `Run ${one ? withRunId : runId} not found`);
  if (one.factory_id !== other.factory_id) return refusal("bad_request", `Run ${runId} belongs to factory ${one.factory_id} and run ${withRunId} to ${other.factory_id}. Compare two runs of one factory`);
  const unfinished = [one, other].find(({ status }) => !isTerminalRunStatus(status) && status !== "waiting-human-review");
  if (unfinished) return refusal("conflict", `Run ${unfinished.id} is ${unfinished.status}, so there is nothing to compare yet`);
  const waits = db
    .select()
    .from(runComparisons)
    .where(and(isNull(runComparisons.better), isPairOf(sql`${runId}`, sql`${withRunId}`)))
    .get();
  if (waits) return { id: waits.id, created: false };
  const id = newId("cmp");
  const [a, b] = randomInt(2) === 0 ? [runId, withRunId] : [withRunId, runId];
  db.insert(runComparisons).values({ id, factory_id: one.factory_id, a_run_id: a, b_run_id: b, created_at: at }).run();
  return { id, created: true };
};

const isArtifact = Schema.is(ArtifactSchema);
const isObject = Schema.is(Schema.JsonObject);

/** A value without what names a file or the run it is from; nothing when there is no more to it. */
const unmarked = (value: Schema.Json, runId: string): ReadonlyArray<Schema.Json> => {
  if (typeof value === "string") return /^(file|r2):\/\//.test(value) ? [] : [value.replaceAll(runId, "…")];
  if (typeof value !== "object" || value === null) return value === null ? [] : [value];
  if (isArtifact(value)) return [];
  if (!isObject(value)) {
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
  if (!isObject(a) || !isObject(b)) return { same: [], differences: [{ name, a, b }] };
  const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => ({ key, ...weigh(`${name}.${key}`, a[key] ?? null, b[key] ?? null) }));
  const same = fields.flatMap(({ key, same: values }) => values.map((value) => [key, value] as const));
  return { same: same.length > 0 ? [Object.fromEntries(same)] : [], differences: fields.flatMap(({ differences }) => differences) };
};

const comparedRun = (db: ControlPlaneSqlite, run: RunRow): ComparedRun => ({
  id: run.id,
  status: run.status,
  ended: isTerminalRunStatus(run.status),
  armId: run.arm_id,
  version: Option.getOrUndefined(decodeMadeWith(run.manifest_json))?.factoryVersion ?? null,
  score: run.rubric_score,
  costMillicents: run.cost_millicents,
  createdAt: run.created_at,
  approvalId: waitingGate(db, run.id)?.id ?? null,
  verdict: run.human_verdict,
});

/** SQL for "nobody has judged this run yet, and somebody can": it waits for a person, or passed without one. */
const TO_JUDGE = sql`((r.status = 'passed' AND r.human_verdict IS NULL)
  OR EXISTS (SELECT 1 FROM ${approvalGates} WHERE ${approvalGates.run_id} = r.id AND ${approvalGates.status} = 'pending'))`;

const CountRows = Schema.Array(Schema.Struct({ n: Schema.Number }));
const countOf = (db: ControlPlaneSqlite, condition: ReturnType<typeof sql>): number =>
  Schema.decodeUnknownSync(CountRows)(db.all(sql`SELECT COUNT(*) AS n FROM factory_runs r WHERE ${condition}`))[0]?.n ?? 0;

/** Which side was which run, what each was made with and what the reviewer said; null until they have answered. */
const outcomeOf = (db: ControlPlaneSqlite, { better, reviewer, answered_at }: ComparisonRow, a: RunRow, b: RunRow, asked: ComparisonOutcome["differences"]): ComparisonOutcome | null => {
  if (better === null || reviewer === null || answered_at === null) return null;
  const settingsOf = ({ manifest_json }: RunRow) => Option.getOrUndefined(decodeMadeWith(manifest_json))?.config ?? {};
  return {
    better,
    reviewer,
    answeredAt: answered_at,
    a: comparedRun(db, a),
    b: comparedRun(db, b),
    differences: [...asked, ...weigh("settings", settingsOf(a), settingsOf(b)).differences],
    toJudge: countOf(db, sql`r.factory_id = ${a.factory_id} AND r.title IN (${a.title}, ${b.title}) AND r.id NOT IN (${a.id}, ${b.id}) AND ${TO_JUDGE}`),
  };
};

/** What the runs domain knows of a comparison. The settings of the factory's review page go with it. */
export type ComparedRuns = Omit<Comparison, "settings">;

const readComparison = (db: ControlPlaneSqlite, id: string): ComparedRuns | undefined => {
  const row = findComparison(db, id);
  const [a, b] = row ? [findRunUnderReview(db, row.a_run_id), findRunUnderReview(db, row.b_run_id)] : [];
  const [runA, runB] = row ? [findRun(db, row.a_run_id), findRun(db, row.b_run_id)] : [];
  if (!row || !a || !b || !runA || !runB) return undefined;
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

const findFile = (db: ControlPlaneSqlite, id: string, side: Side, n: number): { readonly runId: string; readonly filename: string } | DurableWorkflowError => {
  const row = findComparison(db, id);
  const filename = row && findRunUnderReview(db, runOn(row, side))?.main[n - 1]?.name;
  return row && filename !== undefined ? { runId: runOn(row, side), filename } : refusal("not_found", `Comparison ${id} has no file ${side}/${n}`);
};

/** Which of the two a reviewer finds better, and what they say of each. */
export interface ComparisonAnswer {
  readonly id: string;
  readonly better: Preference;
  readonly a?: Remarks | undefined;
  readonly b?: Remarks | undefined;
  readonly reviewer: string;
}

/** What an answer said of one of the two runs. */
export interface SaidOfRun {
  readonly side: Side;
  readonly runId: string;
  readonly factoryId: string;
  readonly verdict: "better" | "worse" | "same";
}

const answerComparison = (db: ControlPlaneSqlite, { id, better, reviewer, ...said }: ComparisonAnswer, at: string): ReadonlyArray<SaidOfRun> | DurableWorkflowError => {
  const row = findComparison(db, id);
  if (!row) return refusal("not_found", `Comparison ${id} not found`);
  if (row.better !== null) return refusal("conflict", `Comparison ${id} was answered already, by ${row.reviewer ?? "somebody"}`);
  db.update(runComparisons).set({ better, reviewer, answered_at: at }).where(eq(runComparisons.id, id)).run();
  return (["a", "b"] as const).map((side) => {
    const runId = runOn(row, side);
    const verdict = better === "same" ? "same" : better === side ? "better" : "worse";
    const factoryId = row.factory_id;
    insertAnnotation(db, { ...said[side], runId, factoryId, verdict, reviewer, review: waitingGate(db, runId)?.gate_id, comparison: id, aiPassed: runAiPassed(db, runId), createdAt: at });
    return { side, runId, factoryId, verdict };
  });
};

/** Other results of a run's title. */
export interface OtherResults {
  /** The one to compare it with: at the same point, and not compared with it before. */
  readonly compareWith: string | null;
  /** How many are still on their way there. */
  readonly stillMaking: number;
}

const IdRows = Schema.Array(Schema.Struct({ id: Schema.String }));

const findOthers = (db: ControlPlaneSqlite, runId: string): OtherResults => {
  const run = findRun(db, runId);
  if (!run) return { compareWith: null, stillMaking: 0 };
  const gate = waitingGate(db, runId);
  const atSamePoint = gate
    ? sql`EXISTS (SELECT 1 FROM ${approvalGates} WHERE ${approvalGates.run_id} = r.id AND ${approvalGates.status} = 'pending' AND ${approvalGates.gate_id} = ${gate.gate_id})`
    : run.status === "passed" && run.human_verdict === null
      ? sql`(r.status = 'passed' AND r.human_verdict IS NULL)`
      : sql`0`;
  const ofTitle = sql`r.factory_id = ${run.factory_id} AND r.title = ${run.title} AND r.id <> ${runId}`;
  const compared = sql`EXISTS (SELECT 1 FROM ${runComparisons} WHERE better IS NOT NULL AND ${isPairOf(sql`r.id`, sql`${runId}`)})`;
  const [partner] = Schema.decodeUnknownSync(IdRows)(
    db.all(sql`SELECT r.id FROM factory_runs r WHERE ${ofTitle} AND ${atSamePoint} AND NOT ${compared}
      ORDER BY r.input_sha256 = ${run.input_sha256} DESC, r.created_at, r.id LIMIT 1`),
  );
  return { compareWith: partner?.id ?? null, stillMaking: countOf(db, sql`${ofTitle} AND r.status NOT IN ${TERMINAL_RUN_STATUSES} AND NOT ${atSamePoint}`) };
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

const MetRows = Schema.Array(
  Schema.Struct({
    factory_id: Schema.String,
    better: PreferenceSchema,
    a_arm: Schema.String,
    b_arm: Schema.String,
    a_version: Schema.NullOr(Schema.String),
    b_version: Schema.NullOr(Schema.String),
  }),
);

const countContests = (db: ControlPlaneSqlite, factoryId: string | undefined): ReadonlyArray<Contest> => {
  const met = Schema.decodeUnknownSync(MetRows)(
    db.all(sql`SELECT c.factory_id, c.better, a.arm_id AS a_arm, b.arm_id AS b_arm,
        json_extract(a.manifest_json, '$.factoryVersion') AS a_version, json_extract(b.manifest_json, '$.factoryVersion') AS b_version
      FROM run_comparisons c JOIN factory_runs a ON a.id = c.a_run_id JOIN factory_runs b ON b.id = c.b_run_id
      WHERE c.better IS NOT NULL AND ${factoryId === undefined ? sql`1` : sql`c.factory_id = ${factoryId}`}`),
  );
  const contests = new Map<string, Omit<Contest, "chance">>();
  for (const { factory_id, better, a_arm, b_arm, a_version, b_version } of met) {
    for (const [by, a, b] of [["arm", a_arm, b_arm], ["version", a_version, b_version]] as const) {
      if (a === null || b === null || a === b) continue;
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

const attempt = sqliteAttempt((failure) => new DurableWorkflowError(failure));
const orRefused = <A>(kept: A | DurableWorkflowError): Effect.Effect<A, DurableWorkflowError> => (kept instanceof DurableWorkflowError ? Effect.fail(kept) : Effect.succeed(kept));

/** The service behind comparing runs, on the control-plane database. */
export const makeRunComparisons = (db: ControlPlaneSqlite) => ({
  /**
   * Put two runs side by side, or find where they are already and wait for an answer. `not_found` for an unknown
   * run, `bad_request` for one run twice or two factories, and `conflict` for a run that is still being made.
   */
  open: ({ runId, withRunId }: { readonly runId: string; readonly withRunId: string }): Effect.Effect<{ readonly id: string; readonly created: boolean }, DurableWorkflowError> =>
    attempt("tx", () => db.transaction((tx) => openComparison(tx, [runId, withRunId], new Date().toISOString()), { behavior: "immediate" })).pipe(Effect.flatMap(orRefused)),

  /** What a reviewer may see of a comparison, or undefined when there is none. */
  get: (id: string): Effect.Effect<ComparedRuns | undefined, DurableWorkflowError> => attempt("tx", () => db.transaction((tx) => readComparison(tx, id))),

  /** Keep a reviewer's answer. `conflict` when there is one already. */
  answer: (answer: ComparisonAnswer): Effect.Effect<ReadonlyArray<SaidOfRun>, DurableWorkflowError> =>
    attempt("tx", () => db.transaction((tx) => answerComparison(tx, answer, new Date().toISOString()), { behavior: "immediate" })).pipe(Effect.flatMap(orRefused)),

  /** The file behind an address that a comparison gives, counted from 1. */
  file: (id: string, side: Side, n: number): Effect.Effect<{ readonly runId: string; readonly filename: string }, DurableWorkflowError> =>
    attempt("tx", () => db.transaction((tx) => findFile(tx, id, side, n))).pipe(Effect.flatMap(orRefused)),

  /** What else there is of a run's title. */
  others: (runId: string): Effect.Effect<OtherResults, DurableWorkflowError> => attempt("tx", () => db.transaction((tx) => findOthers(tx, runId))),

  /** How often each of two arms, and each of two versions, was preferred over the other. */
  contests: (factoryId?: string): Effect.Effect<ReadonlyArray<Contest>, DurableWorkflowError> => attempt("tx", () => countContests(db, factoryId)),
});

export type RunComparisons = ReturnType<typeof makeRunComparisons>;
