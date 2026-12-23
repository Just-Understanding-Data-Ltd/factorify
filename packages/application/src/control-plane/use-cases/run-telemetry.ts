/**
 * What the studio shows about runs: the filtered run list, each run's spans (also as OTLP), its
 * workflow DAG with journal and sessions, and the outcome metrics recorded against it.
 */
import { Effect } from "effect";
import { correctArmReward } from "@factorify/bandit-arms";
import { insertRunMetric, rescoreRun, settleRunReward, toOtlpExport } from "@factorify/factory-runs";
import { SCORE_METRIC } from "@factorify/sdk/factory-settings";
import { fromDomainError, refuse, useCase } from "../use-case";
import * as contract from "../catalog/run-telemetry";
import { requireRun } from "./runs";

export const listRuns = useCase({
  ...contract.listRuns,
  deps: ["enterpriseRepo"],
  run: (deps, input) =>
    deps.enterpriseRepo.listRunsKeyset({
      ...(input.factoryId ? { factoryId: input.factoryId } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.bucket ? { bucket: input.bucket } : {}),
      ...(input.stage ? { stage: input.stage } : {}),
      ...(input.search ? { search: input.search } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      ...(input.rootsOnly ? { rootsOnly: true } : {}),
      unannotatedOnly: input.unannotatedOnly,
      onlyDisagreements: input.onlyDisagreements,
      limit: input.limit,
    }),
});

export const listRunSpans = useCase({
  ...contract.listRunSpans,
  deps: ["runSpans"],
  run: (deps, { runId, format }) =>
    deps.runSpans.listForRun(runId).pipe(
      Effect.mapError(fromDomainError),
      Effect.map((spans) => (format === "otlp" ? toOtlpExport(runId, spans) : { runId, spans })),
    ),
});

export const listRunMetrics = useCase({
  ...contract.listRunMetrics,
  deps: ["runMetrics"],
  run: (deps, { runId }) =>
    deps.runMetrics.listForRun(runId).pipe(
      Effect.mapError(fromDomainError),
      Effect.map((metrics) => ({ metrics })),
    ),
});

export const recordRunMetric = useCase({
  ...contract.recordRunMetric,
  deps: ["db", "execRepo", "instrumentation", "bus"],
  run: (deps, { runId, ...input }) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, runId);
      const isScore = input.metricKey === SCORE_METRIC;
      if (isScore && !(input.value >= 0 && input.value <= 100)) {
        return yield* refuse("bad_request", "A run's score is a number from 0 to 100");
      }
      const { orm } = deps.db;
      const id = yield* deps.db.withImmediateTx(() => {
        const of = { factoryId: run.factory_id, armId: run.arm_id };
        const at = new Date().toISOString();
        const recorded = insertRunMetric(orm, { runId, ...of, input });
        if (isScore) rescoreRun(orm, { runId, score: input.value, at });
        const change = settleRunReward(orm, { runId, factoryId: run.factory_id, metricKey: input.metricKey });
        if (change !== 0) correctArmReward(orm, { ...of, change, at });
        return recorded;
      });
      yield* deps.instrumentation.emit({
        eventType: "metric_recorded",
        actor: "operator",
        runId,
        factoryId: run.factory_id,
        payload: { metricId: id, metricKey: input.metricKey, value: input.value, source: input.source },
      });
      deps.bus.emit("metric.recorded", { runId, metricKey: input.metricKey, value: input.value });
      return { ok: true as const, id };
    }),
});

export const runTelemetryUseCases = [listRuns, listRunSpans, listRunMetrics, recordRunMetric] as const;
