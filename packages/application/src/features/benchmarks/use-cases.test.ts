import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeBenchmarks } from "@domains/factories";
import { makeAuditLog } from "@domains/audit";
import {
  addBenchmarkCase,
  createBenchmark,
  deleteBenchmark,
  getBenchmark,
  promoteBenchmarkArm,
  removeBenchmarkCase,
  replayBenchmark,
} from "./use-cases";
import { failureCode, openUseCaseTestDb } from "../../platform/testing";

const setup = () => Effect.gen(function* () {
  const testDb = yield* openUseCaseTestDb();
  testDb.db.raw.exec(
    `INSERT INTO factories (id, name, version, output_type, workflow_name, workflow_version, default_rubric_id, updated_at)
     VALUES ('demo-fac', 'Demo Factory', '1.0.0', 'video/mp4', 'article', 1, 'rubric-default', datetime('now'));
     INSERT INTO bandit_arms (id, factory_id, slug, status, trials, reward_sum, config_json, updated_at)
     VALUES ('arm-base', 'demo-fac', 'baseline', 'active', 10, 7.5, '{"prompt":"v1"}', datetime('now')),
            ('arm-cand', 'demo-fac', 'gepa-v2', 'candidate', 10, 9.2, '{"prompt":"v2"}', datetime('now'));
     INSERT INTO factory_runs (id, factory_id, queue_id, arm_id, title, input_sha256, manifest_json, created_at, updated_at)
     VALUES ('run-1', 'demo-fac', 'default', 'arm-base', 'Quadratics', 'sha', '{}', datetime('now'), datetime('now'));`,
  );
  const deps = {
    benchmarks: makeBenchmarks(testDb.db.orm),
    auditLog: makeAuditLog(testDb.db.orm),
    bus: testDb.bus,
  };
  return { ...testDb, deps };
});

describe("benchmark use cases", () => {
  it.effect("freezes a run into its factory's suite, estimates its arms' scores and promotes the winner", () => Effect.gen(function* () {
    const { db, deps, events, auditFor } = yield* setup();
    const added = yield* addBenchmarkCase.run(deps, { suiteId: "auto", runId: "run-1" });
    expect(added.createdNew).toBe(true);
    expect(addBenchmarkCase.http.status?.(added)).toBe(201);
    const suiteId = added.suite.id;

    // Adding the same run again finds the existing case.
    const again = yield* addBenchmarkCase.run(deps, { suiteId, runId: "run-1" });
    expect(addBenchmarkCase.http.status?.(again)).toBe(200);

    const replay = yield* replayBenchmark.run(deps, { suiteId, armIds: ["arm-base", "arm-cand"] });
    expect(replay.matrix.winnerArmId).toBe("arm-cand");
    const trials = db.raw.prepare("SELECT trials FROM bandit_arms WHERE id = 'arm-cand'").get();
    expect(trials?.["trials"]).toBe(10);

    const promoted = yield* promoteBenchmarkArm.run(deps, { suiteId, armId: "arm-cand" });
    expect(promoted).toMatchObject({ ok: true, promoted: true, armId: "arm-cand" });
    expect(db.raw.prepare("SELECT status FROM bandit_arms WHERE id = 'arm-cand'").get()).toEqual({ status: "active" });
    expect(auditFor(suiteId)).toEqual(["benchmark.case_added", "benchmark.replayed"]);
    expect(auditFor("arm-cand")).toEqual(["benchmark.arm_promoted"]);
    expect(events.filter((e) => e.type === "gepa.updated")).toHaveLength(1);

    const detail = yield* getBenchmark.run(deps, { suiteId });
    expect(detail.cases).toHaveLength(1);
    expect(detail.runs).toHaveLength(1);
    yield* removeBenchmarkCase.run(deps, { suiteId, caseId: added.addedCase.id });
    expect(auditFor(suiteId).at(-1)).toBe("benchmark.case_removed");
  }));

  it.effect("anything asked of a suite or case that is not there answers not_found", () => Effect.gen(function* () {
    const { deps, auditFor } = yield* setup();
    const { suite } = yield* createBenchmark.run(deps, { name: "Empty", factoryId: "demo-fac" });
    expect(auditFor(suite.id)).toEqual(["benchmark.suite_created"]);

    const noCase = removeBenchmarkCase.run(deps, { suiteId: suite.id, caseId: "missing" });
    expect(yield* failureCode(noCase)).toBe("not_found");
    expect(auditFor(suite.id)).toEqual(["benchmark.suite_created"]);

    expect(yield* deleteBenchmark.run(deps, { suiteId: suite.id })).toEqual({ ok: true });
    expect(yield* failureCode(deleteBenchmark.run(deps, { suiteId: suite.id }))).toBe("not_found");
    expect(auditFor(suite.id)).toEqual(["benchmark.suite_created", "benchmark.suite_deleted"]);
    expect(yield* failureCode(getBenchmark.run(deps, { suiteId: suite.id }))).toBe("not_found");
    expect(yield* failureCode(replayBenchmark.run(deps, { suiteId: suite.id }))).toBe("not_found");
    expect(
      yield* failureCode(addBenchmarkCase.run(deps, { suiteId: "auto", runId: "missing" })),
    ).toBe("not_found");
  }));
});
