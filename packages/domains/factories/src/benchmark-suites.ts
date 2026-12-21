/**
 * Benchmark suites on the control-plane SQLite database: frozen past runs of one factory, compared
 * offline across bandit arms so a candidate can be judged and promoted without touching the live
 * bandit's trials. Runs and arms are read, and the promoted arm written, through their owning
 * domains inside the same BEGIN IMMEDIATE transaction.
 */
import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq } from "drizzle-orm";
import { Data, Effect, Schema } from "effect";
import { activateArm, findArmFactoryId, listFactoryArms } from "@tx-agent-kit/bandit-arms";
import { factoryPassMark, findRunForBenchmark } from "@tx-agent-kit/factory-runs";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { BenchmarkComparisonMatrix, computeBenchmarkComparison, estimateReplayCellFromLiveArmMean } from "./benchmark";
import { benchmarkCases, benchmarkRuns, benchmarkSuites } from "./schema.control-plane";

export type BenchmarkSuite = typeof benchmarkSuites.$inferSelect;
export type BenchmarkCase = typeof benchmarkCases.$inferSelect;

export interface BenchmarkSuiteSummary extends BenchmarkSuite {
  readonly caseCount: number;
  readonly runCount: number;
  readonly lastWinnerArmId: string | null;
}

export interface BenchmarkReplay {
  readonly id: string;
  readonly status: string;
  readonly armIds: ReadonlyArray<string>;
  readonly winnerArmId: string | null;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly matrix: BenchmarkComparisonMatrix;
}

export interface BenchmarkSuiteDetail {
  readonly suite: BenchmarkSuite;
  readonly cases: ReadonlyArray<BenchmarkCase>;
  readonly runs: ReadonlyArray<BenchmarkReplay>;
}

export interface AddedBenchmarkCase {
  readonly suite: BenchmarkSuite;
  readonly addedCase: BenchmarkCase;
  readonly createdNew: boolean;
}

export class BenchmarkError extends Data.TaggedError("BenchmarkError")<{
  readonly code: "bad_request" | "not_found" | "conflict" | "db_error";
  readonly message: string;
}> {}

/** A replay compares at most this many arms when the caller names none. */
const DEFAULT_REPLAY_ARMS = 4;
const RECENT_REPLAYS = 15;

const decodeArmIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeMatrix = Schema.decodeUnknownSync(Schema.fromJsonString(BenchmarkComparisonMatrix));

const newId = (prefix: string): string => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;

const IMMEDIATE = { behavior: "immediate" } as const;

/** Run a synchronous Drizzle transaction, reporting driver and decode failures. */
const attempt = <A>(body: () => A): Effect.Effect<A, BenchmarkError> =>
  Effect.try({
    try: body,
    catch: (err) => new BenchmarkError(describeSqliteFailure("tx", err instanceof Error ? err : String(err))),
  });

const selectSuite = (db: ControlPlaneSqlite, id: string): BenchmarkSuite | undefined =>
  db.select().from(benchmarkSuites).where(eq(benchmarkSuites.id, id)).get();

const countWhere = (db: ControlPlaneSqlite, table: typeof benchmarkCases | typeof benchmarkRuns, suiteId: string) =>
  db.select({ n: count() }).from(table).where(eq(table.suite_id, suiteId)).get()?.n ?? 0;

const touchSuite = (db: ControlPlaneSqlite, suiteId: string, at: string): void => {
  db.update(benchmarkSuites).set({ updated_at: at }).where(eq(benchmarkSuites.id, suiteId)).run();
};

/** The suite a run is added to: the named one, or for "auto" the factory's oldest suite, created when it has none. */
const resolveSuite = (
  tx: ControlPlaneSqlite,
  suiteId: string,
  run: { readonly factory_id: string; readonly arm_id: string },
  at: string,
): BenchmarkSuite | undefined => {
  if (suiteId !== "auto") return selectSuite(tx, suiteId);
  const existing = tx
    .select()
    .from(benchmarkSuites)
    .where(eq(benchmarkSuites.factory_id, run.factory_id))
    .orderBy(asc(benchmarkSuites.created_at))
    .limit(1)
    .get();
  if (existing) return existing;
  return tx
    .insert(benchmarkSuites)
    .values({
      id: newId("bench"),
      name: `${run.factory_id} Golden Benchmark`,
      factory_id: run.factory_id,
      description: "Frozen production runs used for side-by-side offline arm comparison.",
      baseline_arm_id: run.arm_id || null,
      created_at: at,
      updated_at: at,
    })
    .returning()
    .get();
};

type AddCaseOutcome =
  | AddedBenchmarkCase
  | { readonly _tag: "FactoryMismatch"; readonly suiteFactoryId: string; readonly runFactoryId: string }
  | null;

/** The benchmarks service on the control-plane database. */
export const makeBenchmarks = (db: ControlPlaneSqlite) => ({
  listSuites: (): Effect.Effect<ReadonlyArray<BenchmarkSuiteSummary>, BenchmarkError> =>
    attempt(() =>
      db.transaction(
        (tx) =>
          tx
            .select()
            .from(benchmarkSuites)
            .orderBy(desc(benchmarkSuites.updated_at))
            .all()
            .map((suite) => ({
              ...suite,
              caseCount: countWhere(tx, benchmarkCases, suite.id),
              runCount: countWhere(tx, benchmarkRuns, suite.id),
              lastWinnerArmId:
                tx
                  .select({ winner_arm_id: benchmarkRuns.winner_arm_id })
                  .from(benchmarkRuns)
                  .where(eq(benchmarkRuns.suite_id, suite.id))
                  .orderBy(desc(benchmarkRuns.started_at))
                  .limit(1)
                  .get()?.winner_arm_id ?? null,
            })),
        IMMEDIATE,
      ),
    ),

  getSuiteDetail: (suiteId: string): Effect.Effect<BenchmarkSuiteDetail | null, BenchmarkError> =>
    attempt(() =>
      db.transaction((tx) => {
        const suite = selectSuite(tx, suiteId);
        if (!suite) return null;
        const cases = tx
          .select()
          .from(benchmarkCases)
          .where(eq(benchmarkCases.suite_id, suiteId))
          .orderBy(desc(benchmarkCases.created_at))
          .all();
        const runs = tx
          .select()
          .from(benchmarkRuns)
          .where(eq(benchmarkRuns.suite_id, suiteId))
          .orderBy(desc(benchmarkRuns.started_at))
          .limit(RECENT_REPLAYS)
          .all()
          .map((r) => ({
            id: r.id,
            status: r.status,
            armIds: decodeArmIds(r.arm_ids_json),
            winnerArmId: r.winner_arm_id,
            startedAt: r.started_at,
            completedAt: r.completed_at,
            matrix: decodeMatrix(r.results_json),
          }));
        return { suite, cases, runs };
      }, IMMEDIATE),
    ),

  createSuite: (input: {
    readonly name: string;
    readonly factoryId: string;
    readonly description?: string;
    readonly baselineArmId?: string;
  }): Effect.Effect<BenchmarkSuite, BenchmarkError> =>
    attempt(() =>
      db.transaction((tx) => {
        const now = new Date().toISOString();
        return tx
          .insert(benchmarkSuites)
          .values({
            id: newId("bench"),
            name: input.name.trim(),
            factory_id: input.factoryId.trim(),
            description: input.description?.trim() ?? "",
            baseline_arm_id: input.baselineArmId?.trim() || null,
            created_at: now,
            updated_at: now,
          })
          .returning()
          .get();
      }, IMMEDIATE),
    ),

  /** Delete a suite with its cases and replays. Whether the suite existed. */
  deleteSuite: (suiteId: string): Effect.Effect<boolean, BenchmarkError> =>
    attempt(() =>
      db.transaction((tx) => {
        tx.delete(benchmarkCases).where(eq(benchmarkCases.suite_id, suiteId)).run();
        tx.delete(benchmarkRuns).where(eq(benchmarkRuns.suite_id, suiteId)).run();
        return Number(tx.delete(benchmarkSuites).where(eq(benchmarkSuites.id, suiteId)).run().changes) > 0;
      }, IMMEDIATE),
    ),

  /**
   * Freeze a run as a case of a suite; suite id "auto" uses, or creates, the run's factory suite.
   * Adding a run twice finds the existing case. Null when the run or the suite does not exist.
   */
  addRunToBenchmark: (params: {
    readonly suiteId: string;
    readonly runId: string;
  }): Effect.Effect<AddedBenchmarkCase | null, BenchmarkError> =>
    attempt(() =>
      db.transaction((tx): AddCaseOutcome => {
        const now = new Date().toISOString();
        const run = findRunForBenchmark(tx, params.runId);
        if (!run) return null;
        const suite = resolveSuite(tx, params.suiteId, run, now);
        if (!suite) return null;
        if (suite.factory_id !== run.factory_id) {
          return { _tag: "FactoryMismatch", suiteFactoryId: suite.factory_id, runFactoryId: run.factory_id };
        }

        const existing = tx
          .select()
          .from(benchmarkCases)
          .where(and(eq(benchmarkCases.suite_id, suite.id), eq(benchmarkCases.source_run_id, run.id)))
          .get();
        if (existing) return { suite, addedCase: existing, createdNew: false };

        const addedCase = tx
          .insert(benchmarkCases)
          .values({
            id: newId("bcase"),
            suite_id: suite.id,
            source_run_id: run.id,
            title: run.title || run.id,
            input_payload_json: run.manifest_json || "{}",
            input_sha256: run.input_sha256,
            expected_verdict: run.human_verdict,
            baseline_score: run.rubric_score,
            created_at: now,
          })
          .returning()
          .get();
        touchSuite(tx, suite.id, now);
        return { suite, addedCase, createdNew: true };
      }, IMMEDIATE),
    ).pipe(
      Effect.flatMap((out) =>
        out !== null && "_tag" in out
          ? Effect.fail(
              new BenchmarkError({
                code: "bad_request",
                message: `Run ${params.runId} is from factory ${out.runFactoryId}; suite ${params.suiteId} benchmarks ${out.suiteFactoryId}`,
              }),
            )
          : Effect.succeed(out),
      ),
    ),

  /** Take one case out of a suite. Whether there was such a case. */
  removeCase: (suiteId: string, caseId: string): Effect.Effect<boolean, BenchmarkError> =>
    attempt(() =>
      db.transaction(
        (tx) =>
          Number(
            tx
              .delete(benchmarkCases)
              .where(and(eq(benchmarkCases.suite_id, suiteId), eq(benchmarkCases.id, caseId)))
              .run().changes,
          ) > 0,
        IMMEDIATE,
      ),
    ),

  /**
   * Score every case of a suite for the given arms (default: the factory's first four arms) and
   * record the comparison. The scores are estimates (estimateReplayCellFromLiveArmMean): no arm is
   * run, and the live bandit's trials and rewards are never changed. Null when there is no suite.
   */
  runSuiteReplay: (params: {
    readonly suiteId: string;
    readonly armIds?: ReadonlyArray<string>;
  }): Effect.Effect<{ readonly runId: string; readonly matrix: BenchmarkComparisonMatrix } | null, BenchmarkError> =>
    attempt(() =>
      db.transaction((tx) => {
        const suite = selectSuite(tx, params.suiteId);
        if (!suite) return null;
        const cases = tx
          .select()
          .from(benchmarkCases)
          .where(eq(benchmarkCases.suite_id, suite.id))
          .orderBy(asc(benchmarkCases.created_at))
          .all();
        const factoryArms = listFactoryArms(tx, suite.factory_id);
        const wanted = params.armIds ?? [];
        const selectedArms =
          wanted.length > 0
            ? factoryArms.filter((a) => wanted.includes(a.id))
            : factoryArms.slice(0, DEFAULT_REPLAY_ARMS);

        const passMark = factoryPassMark(tx, suite.factory_id);
        const cells = cases.flatMap((c) => selectedArms.map((arm) => estimateReplayCellFromLiveArmMean(c, arm, passMark)));
        const matrix = computeBenchmarkComparison(cells, suite.baseline_arm_id);
        const now = new Date().toISOString();
        const runId = newId("brun");
        tx.insert(benchmarkRuns)
          .values({
            id: runId,
            suite_id: suite.id,
            status: "completed",
            arm_ids_json: JSON.stringify(selectedArms.map((a) => a.id)),
            results_json: JSON.stringify(matrix),
            winner_arm_id: matrix.winnerArmId,
            started_at: now,
            completed_at: now,
          })
          .run();
        touchSuite(tx, suite.id, now);
        return { runId, matrix };
      }, IMMEDIATE),
    ),

  /**
   * Put an arm into its factory's live rotation and make it the suite's baseline. Only an arm of
   * the suite's own factory may join that factory's rotation.
   */
  promoteWinnerArm: (
    suiteId: string,
    armId: string,
  ): Effect.Effect<{ readonly promoted: boolean; readonly armId: string }, BenchmarkError> =>
    attempt(() =>
      db.transaction((tx) => {
        const suite = selectSuite(tx, suiteId);
        if (!suite) return new BenchmarkError({ code: "not_found", message: `Benchmark suite ${suiteId} not found` });
        const armFactoryId = findArmFactoryId(tx, armId);
        if (armFactoryId === undefined) {
          return new BenchmarkError({ code: "not_found", message: `Bandit arm ${armId} not found` });
        }
        if (armFactoryId !== suite.factory_id) {
          return new BenchmarkError({
            code: "bad_request",
            message: `Arm ${armId} belongs to factory ${armFactoryId}; suite ${suiteId} benchmarks ${suite.factory_id}`,
          });
        }
        const now = new Date().toISOString();
        const promoted = activateArm(tx, armId, now);
        tx.update(benchmarkSuites)
          .set({ baseline_arm_id: armId, updated_at: now })
          .where(eq(benchmarkSuites.id, suiteId))
          .run();
        return { promoted, armId };
      }, IMMEDIATE),
    ).pipe(Effect.flatMap((out) => (out instanceof BenchmarkError ? Effect.fail(out) : Effect.succeed(out)))),
});

export type Benchmarks = ReturnType<typeof makeBenchmarks>;
