/**
 * Benchmarks: suites of frozen past runs replayed offline against bandit arms, so a candidate arm
 * can be compared and promoted without touching the live bandit's trials.
 */
import { Effect } from "effect";
import type { BenchmarkError } from "@tx-agent-kit/factories";
import { ControlPlaneError } from "../schemas";
import { useCase } from "../use-case";
import * as contract from "../catalog/benchmarks";

const fromBenchmarkError = ({ code, message }: BenchmarkError) => new ControlPlaneError({ code, message });

const suiteNotFound = () => new ControlPlaneError({ code: "not_found", message: "Benchmark suite not found" });

export const listBenchmarks = useCase({
  ...contract.listBenchmarks,
  deps: ["benchmarks"],
  run: (deps) =>
    deps.benchmarks.listSuites().pipe(
      Effect.mapError(fromBenchmarkError),
      Effect.map((suites) => ({ suites })),
    ),
});

export const createBenchmark = useCase({
  ...contract.createBenchmark,
  deps: ["benchmarks", "enterpriseRepo"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const suite = yield* deps.benchmarks
        .createSuite({
          name: input.name,
          factoryId: input.factoryId,
          ...(input.description ? { description: input.description } : {}),
          ...(input.baselineArmId ? { baselineArmId: input.baselineArmId } : {}),
        })
        .pipe(Effect.mapError(fromBenchmarkError));
      yield* deps.enterpriseRepo.recordAudit({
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
  deps: ["benchmarks"],
  run: (deps, { suiteId, caseId }) =>
    deps.benchmarks.removeCase(suiteId, caseId).pipe(
      Effect.mapError(fromBenchmarkError),
      Effect.map((ok) => ({ ok })),
    ),
});

export const addBenchmarkCase = useCase({
  ...contract.addBenchmarkCase,
  deps: ["benchmarks"],
  run: (deps, { suiteId, runId }) =>
    Effect.gen(function* () {
      const added = yield* deps.benchmarks
        .addRunToBenchmark({ suiteId, runId })
        .pipe(Effect.mapError(fromBenchmarkError));
      if (!added) {
        return yield* new ControlPlaneError({ code: "not_found", message: "Run or benchmark suite not found" });
      }
      return { ok: true as const, ...added };
    }),
});

export const replayBenchmark = useCase({
  ...contract.replayBenchmark,
  deps: ["benchmarks", "enterpriseRepo"],
  run: (deps, { suiteId, armIds }) =>
    Effect.gen(function* () {
      const replay = yield* deps.benchmarks
        .runSuiteReplay({ suiteId, ...(armIds ? { armIds } : {}) })
        .pipe(Effect.mapError(fromBenchmarkError));
      if (!replay) return yield* suiteNotFound();
      yield* deps.enterpriseRepo.recordAudit({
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
  deps: ["benchmarks", "enterpriseRepo", "bus"],
  run: (deps, { suiteId, armId }) =>
    Effect.gen(function* () {
      const promotion = yield* deps.benchmarks
        .promoteWinnerArm(suiteId, armId)
        .pipe(Effect.mapError(fromBenchmarkError));
      yield* deps.enterpriseRepo.recordAudit({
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
      const detail = yield* deps.benchmarks.getSuiteDetail(suiteId).pipe(Effect.mapError(fromBenchmarkError));
      if (!detail) return yield* suiteNotFound();
      return detail;
    }),
});

export const deleteBenchmark = useCase({
  ...contract.deleteBenchmark,
  deps: ["benchmarks"],
  run: (deps, { suiteId }) =>
    deps.benchmarks.deleteSuite(suiteId).pipe(
      Effect.mapError(fromBenchmarkError),
      Effect.map((ok) => ({ ok })),
    ),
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
