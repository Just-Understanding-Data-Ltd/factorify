/**
 * What the studio shows about runs: the filtered run list, each run's spans (also as OTLP), its
 * workflow DAG with journal and sessions, and the outcome metrics recorded against it.
 */
import { Effect } from "effect";
import { toOtlpExport } from "@tx-agent-kit/factory-runs";
import { ControlPlaneError } from "../schemas";
import { fromDomainError, useCase } from "../use-case";
import * as contract from "../catalog/run-telemetry";

const runNotFound = (runId: string) => new ControlPlaneError({ code: "not_found", message: `Run "${runId}" not found` });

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
  deps: ["execRepo", "runMetrics", "instrumentation", "bus"],
  run: (deps, { runId, ...input }) =>
    Effect.gen(function* () {
      const run = yield* deps.execRepo.getRun(runId);
      if (!run) return yield* runNotFound(runId);
      const out = yield* deps.runMetrics
        .record({ runId, factoryId: run.factory_id, armId: run.arm_id, input })
        .pipe(Effect.mapError(fromDomainError));
      yield* deps.instrumentation.emit({
        eventType: "metric_recorded",
        actor: "operator",
        runId,
        factoryId: run.factory_id,
        payload: { metricKey: input.metricKey, value: input.value, source: input.source },
      });
      deps.bus.emit("metric.recorded", { runId, metricKey: input.metricKey, value: input.value });
      return { ok: true as const, ...out };
    }),
});

export const runTelemetryUseCases = [listRuns, listRunSpans, listRunMetrics, recordRunMetric] as const;
