/**
 * Benchmark suites on the control-plane SQLite database: frozen past runs of one factory, for which the
 * score of each bandit arm is estimated from past results. No arm is run, and the live bandit's trials
 * do not change. Runs and arms are read, and the promoted arm written, through their owning
 * domains inside the same BEGIN IMMEDIATE transaction.
 */
import { and, asc, count, desc, eq } from "drizzle-orm";
import { type Effect, Schema } from "effect";
import { findArmFactoryId, listFactoryArms, setArmStatus } from "@domains/bandit-arms";
import { factoryPassMark, findRunForBenchmark } from "@domains/factory-runs";
import { type ControlPlaneError, type ControlPlaneSqlite, inTransaction, newHexId, refuse } from "@factorify/runtime";
import {
  type AddedBenchmarkCase,
  BenchmarkComparisonMatrix,
  type BenchmarkSuite,
  type BenchmarkSuiteDetail,
  type BenchmarkSuiteSummary,
} from "./benchmark-schema";
import { computeBenchmarkComparison, estimateCell } from "./benchmark";
import { benchmarkCases, benchmarkRuns, benchmarkSuites } from "./schema";

/** A comparison takes at most this many arms when the caller names none. */
const DEFAULT_REPLAY_ARMS = 4;
const RECENT_REPLAYS = 15;

const decodeArmIds = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeMatrix = Schema.decodeUnknownSync(Schema.fromJsonString(BenchmarkComparisonMatrix));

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
      id: newHexId("bench", 10),
      name: `${run.factory_id} Golden Benchmark`,
      factory_id: run.factory_id,
      description: "Past runs that arms are compared on.",
      baseline_arm_id: run.arm_id || null,
      created_at: at,
      updated_at: at,
    })
    .returning()
    .get();
};

/** The benchmarks service on the control-plane database. */
export const makeBenchmarks = (db: ControlPlaneSqlite) => ({
  listSuites: (): Effect.Effect<ReadonlyArray<BenchmarkSuiteSummary>, ControlPlaneError> =>
    inTransaction(
      db,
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
      "deferred",
    ),

  getSuiteDetail: (suiteId: string): Effect.Effect<BenchmarkSuiteDetail | null, ControlPlaneError> =>
    inTransaction(db, (tx) => {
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
    }, "deferred"),

  createSuite: (input: {
    readonly name: string;
    readonly factoryId: string;
    readonly description?: string;
    readonly baselineArmId?: string;
  }): Effect.Effect<BenchmarkSuite, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      const now = new Date().toISOString();
      return tx
        .insert(benchmarkSuites)
        .values({
          id: newHexId("bench", 10),
          name: input.name.trim(),
          factory_id: input.factoryId.trim(),
          description: input.description?.trim() ?? "",
          baseline_arm_id: input.baselineArmId?.trim() || null,
          created_at: now,
          updated_at: now,
        })
        .returning()
        .get();
    }),

  /** Delete a suite with its cases and comparisons. Whether the suite existed. */
  deleteSuite: (suiteId: string): Effect.Effect<boolean, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      tx.delete(benchmarkCases).where(eq(benchmarkCases.suite_id, suiteId)).run();
      tx.delete(benchmarkRuns).where(eq(benchmarkRuns.suite_id, suiteId)).run();
      return Number(tx.delete(benchmarkSuites).where(eq(benchmarkSuites.id, suiteId)).run().changes) > 0;
    }),

  /**
   * Freeze a run as a case of a suite; suite id "auto" uses, or creates, the run's factory suite.
   * Adding a run twice finds the existing case. Null when the run or the suite does not exist.
   */
  addRunToBenchmark: (params: {
    readonly suiteId: string;
    readonly runId: string;
  }): Effect.Effect<AddedBenchmarkCase | null, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      const now = new Date().toISOString();
      const run = findRunForBenchmark(tx, params.runId);
      if (!run) return null;
      const suite = resolveSuite(tx, params.suiteId, run, now);
      if (!suite) return null;
      if (suite.factory_id !== run.factory_id) {
        return refuse("bad_request", `Run ${params.runId} is from factory ${run.factory_id}; suite ${params.suiteId} benchmarks ${suite.factory_id}`);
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
          id: newHexId("bcase", 10),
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
    }),

  /** Take one case out of a suite. Whether there was such a case. */
  removeCase: (suiteId: string, caseId: string): Effect.Effect<boolean, ControlPlaneError> =>
    inTransaction(
      db,
      (tx) =>
        Number(
          tx
            .delete(benchmarkCases)
            .where(and(eq(benchmarkCases.suite_id, suiteId), eq(benchmarkCases.id, caseId)))
            .run().changes,
        ) > 0,
    ),

  /**
   * Estimate every case of a suite for the given arms (default: the factory's first four arms) and
   * record the comparison. An arm without trials gets no score, and is listed as untried. The live
   * bandit's trials and rewards are never changed. Null when there is no suite.
   */
  runSuiteReplay: (params: {
    readonly suiteId: string;
    readonly armIds?: ReadonlyArray<string>;
  }): Effect.Effect<{ readonly runId: string; readonly matrix: BenchmarkComparisonMatrix } | null, ControlPlaneError> =>
    inTransaction(db, (tx) => {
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
      const tried = selectedArms.filter(({ trials }) => trials > 0);
      const untried = selectedArms.filter(({ trials }) => trials === 0).map(({ slug }) => slug);
      const cells = cases.flatMap((c) => tried.map((arm) => estimateCell(c, arm, passMark)));
      const matrix = computeBenchmarkComparison(cells, suite.baseline_arm_id, untried);
      const now = new Date().toISOString();
      const runId = newHexId("brun", 10);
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
    }),

  /**
   * Put an arm into its factory's live rotation and make it the suite's baseline. Only an arm of
   * the suite's own factory may join that factory's rotation.
   */
  promoteWinnerArm: (
    suiteId: string,
    armId: string,
  ): Effect.Effect<{ readonly promoted: boolean; readonly armId: string }, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      const suite = selectSuite(tx, suiteId);
      if (!suite) return refuse("not_found", `Benchmark suite ${suiteId} not found`);
      const armFactoryId = findArmFactoryId(tx, armId);
      if (armFactoryId === undefined) return refuse("not_found", `Bandit arm ${armId} not found`);
      if (armFactoryId !== suite.factory_id) {
        return refuse("bad_request", `Arm ${armId} belongs to factory ${armFactoryId}; suite ${suiteId} benchmarks ${suite.factory_id}`);
      }
      const now = new Date().toISOString();
      const promoted = setArmStatus(tx, armId, "active", now);
      tx.update(benchmarkSuites)
        .set({ baseline_arm_id: armId, updated_at: now })
        .where(eq(benchmarkSuites.id, suiteId))
        .run();
      return { promoted, armId };
    }),
});

export type Benchmarks = ReturnType<typeof makeBenchmarks>;
