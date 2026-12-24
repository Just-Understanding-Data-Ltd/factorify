// The factories domain's benchmarks service against the live control-plane DDL. The domain has no
// SQLite harness of its own yet, so its service tests run here next to the migrations.
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeBenchmarks } from "@domains/factories";
import { controlPlaneSchema } from "../../platform/db/schema";
import {
  createBenchmarkCasesFactory,
  createBenchmarkRunsFactory,
  createBenchmarkSuitesFactory,
} from "@domains/factories/testing";
import { failureOf } from "@factorify/testing/testing";
import { openTestDb } from "../../platform/testing";

const { benchmarkCases, benchmarkRuns, benchmarkSuites } = controlPlaneSchema;

const emptyMatrix = { baselineArmId: null, winnerArmId: null, armSummaries: [], cells: [] };

const setup = async () => {
  const db = await Effect.runPromise(openTestDb());
  db.raw.exec(
    `INSERT INTO bandit_arms (id, factory_id, slug, status, trials, reward_sum, config_json, updated_at)
     VALUES ('arm-a1', 'fac-a', 'a1', 'active', 3, 1, '{}', 't0'),
            ('arm-a2', 'fac-a', 'a2', 'candidate', 9, 2, '{}', 't0'),
            ('arm-a3', 'fac-a', 'a3', 'active', 8, 4, '{}', 't0'),
            ('arm-a4', 'fac-a', 'a4', 'retired', 1, 1, '{}', 't0'),
            ('arm-a5', 'fac-a', 'a5', 'active', 1, 0, '{}', 't0'),
            ('arm-b', 'fac-b', 'b', 'candidate', 0, 0, '{}', 't0');
     INSERT INTO factory_runs (id, factory_id, queue_id, arm_id, title, input_sha256, manifest_json, rubric_score, human_verdict, created_at, updated_at)
     VALUES ('run-a', 'fac-a', 'default', 'arm-a1', '', 'sha-a', '', 71.5, 'approved', 't0', 't0'),
            ('run-b', 'fac-b', 'default', '', 'B', 'sha-b', '{"x":1}', NULL, NULL, 't0', 't0');`,
  );
  return { db, benchmarks: makeBenchmarks(db.orm) };
};

describe("benchmarks service", () => {
  it("lists suites newest first with their case and run counts and the latest winner", async () => {
    const { db, benchmarks } = await setup();
    const older = createBenchmarkSuitesFactory({ factory_id: "fac-a", updated_at: "2026-01-01" });
    const newer = createBenchmarkSuitesFactory({ factory_id: "fac-a", updated_at: "2026-02-01" });
    db.orm.insert(benchmarkSuites).values([older, newer]).run();
    db.orm
      .insert(benchmarkRuns)
      .values([
        createBenchmarkRunsFactory({ suite_id: older.id, winner_arm_id: "arm-old", started_at: "2026-01-01" }),
        createBenchmarkRunsFactory({ suite_id: older.id, winner_arm_id: "arm-new", started_at: "2026-01-02" }),
      ])
      .run();

    const suites = await Effect.runPromise(benchmarks.listSuites());
    expect(suites.map((s) => [s.id, s.caseCount, s.runCount, s.lastWinnerArmId])).toEqual([
      [newer.id, 0, 0, null],
      [older.id, 0, 2, "arm-new"],
    ]);
  });

  it("reads a suite with its cases and its 15 latest comparisons decoded", async () => {
    const { db, benchmarks } = await setup();
    const suite = createBenchmarkSuitesFactory({ factory_id: "fac-a" });
    db.orm.insert(benchmarkSuites).values(suite).run();
    db.orm
      .insert(benchmarkCases)
      .values(createBenchmarkCasesFactory({ suite_id: suite.id }))
      .run();
    db.orm
      .insert(benchmarkRuns)
      .values(
        Array.from({ length: 16 }, (_, i) =>
          createBenchmarkRunsFactory({
            suite_id: suite.id,
            arm_ids_json: JSON.stringify([`arm-${i}`]),
            results_json: JSON.stringify(emptyMatrix),
            started_at: `2026-01-${String(i + 1).padStart(2, "0")}`,
          }),
        ),
      )
      .run();

    const detail = await Effect.runPromise(benchmarks.getSuiteDetail(suite.id));
    expect(detail?.cases).toHaveLength(1);
    expect(detail?.runs).toHaveLength(15);
    expect(detail?.runs[0]).toMatchObject({ armIds: ["arm-15"], matrix: emptyMatrix, startedAt: "2026-01-16" });
    expect(await Effect.runPromise(benchmarks.getSuiteDetail("missing"))).toBeNull();
  });

  it("freezes a run's input, verdict and score, creating the factory suite for `auto` once", async () => {
    const { benchmarks } = await setup();
    const first = await Effect.runPromise(benchmarks.addRunToBenchmark({ suiteId: "auto", runId: "run-a" }));
    expect(first?.createdNew).toBe(true);
    expect(first?.suite).toMatchObject({
      factory_id: "fac-a",
      baseline_arm_id: "arm-a1",
      name: "fac-a Golden Benchmark",
    });
    // An empty title and manifest fall back to the run id and an empty object.
    expect(first?.addedCase).toMatchObject({
      source_run_id: "run-a",
      title: "run-a",
      input_payload_json: "{}",
      input_sha256: "sha-a",
      expected_verdict: "approved",
      baseline_score: 71.5,
    });

    const again = await Effect.runPromise(benchmarks.addRunToBenchmark({ suiteId: "auto", runId: "run-a" }));
    expect(again).toMatchObject({
      createdNew: false,
      suite: { id: first?.suite.id },
      addedCase: { id: first?.addedCase.id },
    });

    // A run with no arm gives its new suite no baseline.
    const other = await Effect.runPromise(benchmarks.addRunToBenchmark({ suiteId: "auto", runId: "run-b" }));
    expect(other?.suite).toMatchObject({ factory_id: "fac-b", baseline_arm_id: null });
    expect(await Effect.runPromise(benchmarks.addRunToBenchmark({ suiteId: "nope", runId: "run-a" }))).toBeNull();
  });

  it("refuses a run from another factory than the suite's", async () => {
    const { benchmarks } = await setup();
    const suite = await Effect.runPromise(benchmarks.createSuite({ name: " A ", factoryId: "fac-a" }));
    expect(suite).toMatchObject({ name: "A", description: "", baseline_arm_id: null });
    const error = await failureOf(benchmarks.addRunToBenchmark({ suiteId: suite.id, runId: "run-b" }));
    expect(error).toMatchObject({
      code: "bad_request",
      message: `Run run-b is from factory fac-b; suite ${suite.id} benchmarks fac-a`,
    });
  });

  it("compares the factory's first four arms by default without touching the live bandit", async () => {
    const { db, benchmarks } = await setup();
    const added = await Effect.runPromise(benchmarks.addRunToBenchmark({ suiteId: "auto", runId: "run-a" }));
    const suiteId = added?.suite.id ?? "";
    const armsBefore = db.raw.prepare("SELECT * FROM bandit_arms ORDER BY id").all();

    const replay = await Effect.runPromise(benchmarks.runSuiteReplay({ suiteId }));
    // By status (active, candidate, retired), then most tried first.
    expect(replay?.matrix.cells.map((c) => c.armId)).toEqual(["arm-a3", "arm-a1", "arm-a5", "arm-a2"]);
    expect(db.raw.prepare("SELECT * FROM bandit_arms ORDER BY id").all()).toEqual(armsBefore);

    const named = await Effect.runPromise(benchmarks.runSuiteReplay({ suiteId, armIds: ["arm-a4", "arm-b"] }));
    expect(named?.matrix.cells.map((c) => c.armId)).toEqual(["arm-a4"]);
    const detail = await Effect.runPromise(benchmarks.getSuiteDetail(suiteId));
    expect(detail?.runs.map((r) => r.armIds)).toContainEqual(["arm-a3", "arm-a1", "arm-a5", "arm-a2"]);
    expect(await Effect.runPromise(benchmarks.runSuiteReplay({ suiteId: "missing" }))).toBeNull();
  });

  it("gives an arm without results no score, lists it as untried and never makes it the winner", async () => {
    const { db, benchmarks } = await setup();
    db.raw.exec(`INSERT INTO bandit_arms (id, factory_id, slug, status, trials, reward_sum, config_json, updated_at)
      VALUES ('arm-b2', 'fac-b', 'b2', 'active', 4, 1, '{}', 't0')`);
    const added = await Effect.runPromise(benchmarks.addRunToBenchmark({ suiteId: "auto", runId: "run-b" }));
    const suiteId = added?.suite.id ?? "";
    const compared = await Effect.runPromise(benchmarks.runSuiteReplay({ suiteId }));
    expect(compared?.matrix).toMatchObject({ winnerArmId: "arm-b2", untriedArms: ["b"], armSummaries: [{ armId: "arm-b2", avgScore: 25 }] });

    const untried = await Effect.runPromise(benchmarks.runSuiteReplay({ suiteId, armIds: ["arm-b"] }));
    expect(untried?.matrix).toEqual({ baselineArmId: null, winnerArmId: null, armSummaries: [], cells: [], untriedArms: ["b"] });
  });

  it("says so when the baseline of the suite was not among the arms compared", async () => {
    const { benchmarks } = await setup();
    const added = await Effect.runPromise(benchmarks.addRunToBenchmark({ suiteId: "auto", runId: "run-a" }));
    const suiteId = added?.suite.id ?? "";
    await Effect.runPromise(benchmarks.promoteWinnerArm(suiteId, "arm-a2"));
    await Effect.runPromise(benchmarks.runSuiteReplay({ suiteId, armIds: ["arm-a1"] }));
    const detail = await Effect.runPromise(benchmarks.getSuiteDetail(suiteId));
    expect(detail?.runs[0]?.matrix).toMatchObject({ baselineArmId: "arm-a1", missingBaselineArmId: "arm-a2" });
  });

  it("still reads a comparison stored with costs and durations", async () => {
    const { db, benchmarks } = await setup();
    const suite = createBenchmarkSuitesFactory({ factory_id: "fac-a" });
    db.orm.insert(benchmarkSuites).values(suite).run();
    const summary = { armId: "arm-a1", armSlug: "a1", caseCount: 1, avgScore: 80, deltaVsBaseline: 0, passRate: 1, isBaseline: true, isWinner: true };
    const cell = { caseId: "c", caseTitle: "C", armId: "arm-a1", armSlug: "a1", rubricScore: 80, passed: true };
    const matrix = {
      baselineArmId: "arm-a1",
      winnerArmId: "arm-a1",
      armSummaries: [{ ...summary, totalCostMillicents: 4000, avgDurationMs: 2000 }],
      cells: [{ ...cell, costMillicents: 4000, durationMs: 2000 }],
    };
    db.orm.insert(benchmarkRuns).values(createBenchmarkRunsFactory({ suite_id: suite.id, arm_ids_json: "[]", results_json: JSON.stringify(matrix) })).run();
    const detail = await Effect.runPromise(benchmarks.getSuiteDetail(suite.id));
    expect(detail?.runs[0]?.matrix).toEqual({ ...matrix, armSummaries: [summary], cells: [cell] });
  });

  it("promotes only an existing arm of the suite's own factory, making it the baseline", async () => {
    const { db, benchmarks } = await setup();
    const suite = await Effect.runPromise(benchmarks.createSuite({ name: "A", factoryId: "fac-a" }));
    expect(await failureOf(benchmarks.promoteWinnerArm("missing", "arm-a2"))).toMatchObject({ code: "not_found" });
    expect(await failureOf(benchmarks.promoteWinnerArm(suite.id, "arm-missing"))).toMatchObject({ code: "not_found" });
    const statusOf = (armId: string) => db.raw.prepare("SELECT status FROM bandit_arms WHERE id = ?").get(armId)?.["status"];
    const before = statusOf("arm-b");
    expect(await failureOf(benchmarks.promoteWinnerArm(suite.id, "arm-b"))).toMatchObject({ code: "bad_request" });
    expect(statusOf("arm-b")).toBe(before);

    expect(await Effect.runPromise(benchmarks.promoteWinnerArm(suite.id, "arm-a2"))).toEqual({
      promoted: true,
      armId: "arm-a2",
    });
    expect(statusOf("arm-a2")).toBe("active");
    const [listed] = await Effect.runPromise(benchmarks.listSuites());
    expect(listed?.baseline_arm_id).toBe("arm-a2");
  });

  it("deletes a suite with its cases and comparisons, and removes one case", async () => {
    const { db, benchmarks } = await setup();
    const added = await Effect.runPromise(benchmarks.addRunToBenchmark({ suiteId: "auto", runId: "run-a" }));
    const suiteId = added?.suite.id ?? "";
    await Effect.runPromise(benchmarks.runSuiteReplay({ suiteId }));
    db.orm
      .insert(benchmarkCases)
      .values(createBenchmarkCasesFactory({ suite_id: suiteId }))
      .run();

    expect(await Effect.runPromise(benchmarks.removeCase(suiteId, "missing"))).toBe(false);
    expect(await Effect.runPromise(benchmarks.removeCase(suiteId, added?.addedCase.id ?? ""))).toBe(true);
    expect(await Effect.runPromise(benchmarks.deleteSuite(suiteId))).toBe(true);
    const left = (table: string) => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.["n"];
    expect([left("benchmark_suites"), left("benchmark_cases"), left("benchmark_runs")]).toEqual([0, 0, 0]);
    expect(await Effect.runPromise(benchmarks.deleteSuite(suiteId))).toBe(false);
  });
});
