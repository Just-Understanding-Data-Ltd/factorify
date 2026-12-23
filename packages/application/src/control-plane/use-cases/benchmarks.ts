/**
 * Benchmarks: suites of frozen past runs, on which bandit arms are compared by an estimate from past
 * results. No arm is run, and the live bandit's trials do not change.
 */
import { Effect } from "effect";
import { fromDomainError, refuse, useCase } from "../use-case";
import * as contract from "../catalog/benchmarks";

const suiteNotFound = () => refuse("not_found", "Benchmark suite not found");

export const listBenchmarks = useCase({
  ...contract.listBenchmarks,
  deps: ["benchmarks"],
  run: (deps) =>
    deps.benchmarks.listSuites().pipe(
      Effect.mapError(fromDomainError),
      Effect.map((suites) => ({ suites })),
    ),
});

export const createBenchmark = useCase({
  ...contract.createBenchmark,
  deps: ["benchmarks", "auditLog"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const suite = yield* deps.benchmarks
        .createSuite({
          name: input.name,
          factoryId: input.factoryId,
          ...(input.description ? { description: input.description } : {}),
          ...(input.baselineArmId ? { baselineArmId: input.baselineArmId } : {}),
        })
        .pipe(Effect.mapError(fromDomainError));
      yield* deps.auditLog.record({
        actor: "operator",
        action: "benchmark.suite_created",
        resourceType: "benchmark",
        resourceId: suite.id,
        detail: { name: suite.name, factoryId: suite.factory_id },
      });
      return { suite };
    }),
});

export const removeBenchmarkCase = useCase({
  ...contract.removeBenchmarkCase,
  deps: ["benchmarks", "auditLog"],
  run: (deps, { suiteId, caseId }) =>
    Effect.gen(function* () {
      const removed = yield* deps.benchmarks.removeCase(suiteId, caseId).pipe(Effect.mapError(fromDomainError));
      if (!removed) return yield* refuse("not_found", "Benchmark case not found");
      yield* deps.auditLog.record({ actor: "operator", action: "benchmark.case_removed", resourceType: "benchmark", resourceId: suiteId, detail: { caseId } });
      return { ok: true as const };
    }),
});

export const addBenchmarkCase = useCase({
  ...contract.addBenchmarkCase,
  deps: ["benchmarks", "auditLog"],
  run: (deps, { suiteId, runId }) =>
    Effect.gen(function* () {
      const added = yield* deps.benchmarks
        .addRunToBenchmark({ suiteId, runId })
        .pipe(Effect.mapError(fromDomainError));
      if (!added) {
        return yield* refuse("not_found", "Run or benchmark suite not found");
      }
      if (added.createdNew) {
        yield* deps.auditLog.record({ actor: "operator", action: "benchmark.case_added", resourceType: "benchmark", resourceId: added.suite.id, detail: { caseId: added.addedCase.id, runId } });
      }
      return { ok: true as const, ...added };
    }),
});

export const replayBenchmark = useCase({
  ...contract.replayBenchmark,
  deps: ["benchmarks", "auditLog"],
  run: (deps, { suiteId, armIds }) =>
    Effect.gen(function* () {
      const replay = yield* deps.benchmarks
        .runSuiteReplay({ suiteId, ...(armIds ? { armIds } : {}) })
        .pipe(Effect.mapError(fromDomainError));
      if (!replay) return yield* suiteNotFound();
      yield* deps.auditLog.record({
        actor: "operator",
        action: "benchmark.replayed",
        resourceType: "benchmark",
        resourceId: suiteId,
        detail: { benchmarkRunId: replay.runId, winnerArmId: replay.matrix.winnerArmId },
      });
      return { ok: true as const, ...replay };
    }),
});

export const promoteBenchmarkArm = useCase({
  ...contract.promoteBenchmarkArm,
  deps: ["benchmarks", "auditLog", "bus"],
  run: (deps, { suiteId, armId }) =>
    Effect.gen(function* () {
      const promotion = yield* deps.benchmarks
        .promoteWinnerArm(suiteId, armId)
        .pipe(Effect.mapError(fromDomainError));
      yield* deps.auditLog.record({
        actor: "operator",
        action: "benchmark.arm_promoted",
        resourceType: "bandit_arm",
        resourceId: armId,
        detail: { suiteId, promoted: promotion.promoted },
      });
      deps.bus.emit("gepa.updated", { armId, promotedFromBenchmark: suiteId });
      return { ok: true as const, ...promotion };
    }),
});

export const getBenchmark = useCase({
  ...contract.getBenchmark,
  deps: ["benchmarks"],
  run: (deps, { suiteId }) =>
    Effect.gen(function* () {
      const detail = yield* deps.benchmarks.getSuiteDetail(suiteId).pipe(Effect.mapError(fromDomainError));
      if (!detail) return yield* suiteNotFound();
      return detail;
    }),
});

export const deleteBenchmark = useCase({
  ...contract.deleteBenchmark,
  deps: ["benchmarks", "auditLog"],
  run: (deps, { suiteId }) =>
    Effect.gen(function* () {
      const deleted = yield* deps.benchmarks.deleteSuite(suiteId).pipe(Effect.mapError(fromDomainError));
      if (!deleted) return yield* suiteNotFound();
      yield* deps.auditLog.record({ actor: "operator", action: "benchmark.suite_deleted", resourceType: "benchmark", resourceId: suiteId });
      return { ok: true as const };
    }),
});

export const benchmarkUseCases = [
  listBenchmarks,
  createBenchmark,
  removeBenchmarkCase,
  addBenchmarkCase,
  replayBenchmark,
  promoteBenchmarkArm,
  getBenchmark,
  deleteBenchmark,
] as const;
