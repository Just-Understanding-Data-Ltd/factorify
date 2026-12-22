/**
 * What the studio shows about runs: the filtered run list, each run's spans (also as OTLP), its
 * workflow DAG with journal and sessions, and the outcome metrics recorded against it.
 */
import { Effect } from "effect";
import { correctArmReward } from "@tx-agent-kit/bandit-arms";
import { insertRunMetric, rescoreRun, toOtlpExport } from "@tx-agent-kit/factory-runs";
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

export const getRunDag = useCase({
  ...contract.getRunDag,
  deps: ["execRepo", "telRepo", "agentSessions", "workflow", "runSpans"],
  run: (deps, { runId }) =>
    Effect.gen(function* () {
      const run = yield* deps.execRepo.getRun(runId);
      if (!run) return yield* runNotFound(runId);
      const factory = yield* deps.telRepo.getFactory(run.factory_id);
      const journal = yield* deps.workflow.listJournalForRun(runId);
      const sessions = yield* deps.agentSessions.list(runId).pipe(Effect.mapError(fromDomainError));
      const spans = yield* deps.runSpans.listForRun(runId).pipe(Effect.mapError(fromDomainError));
      return { run, stagesJson: factory?.stages_json ?? "[]", journal, sessions, spans };
    }),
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
      const run = yield* deps.execRepo.getRun(runId);
      if (!run) return yield* runNotFound(runId);
      const isScore = input.metricKey === contract.SCORE_METRIC;
      if (isScore && !(input.value >= 0 && input.value <= 100)) {
        return yield* new ControlPlaneError({ code: "bad_request", message: "A run's score is a number from 0 to 100" });
      }
      const { orm } = deps.db;
      const id = yield* deps.db.withImmediateTx(() => {
        const of = { factoryId: run.factory_id, armId: run.arm_id };
        if (isScore) {
          const at = new Date().toISOString();
          const scored = rescoreRun(orm, { runId, score: input.value, at });
          if (scored?.rewarded) correctArmReward(orm, { ...of, before: scored.before, after: input.value, at });
        }
        return insertRunMetric(orm, { runId, ...of, input });
      });
      yield* deps.instrumentation.emit({
        eventType: "metric_recorded",
        actor: "operator",
        runId,
        factoryId: run.factory_id,
        payload: { metricKey: input.metricKey, value: input.value, source: input.source },
      });
      deps.bus.emit("metric.recorded", { runId, metricKey: input.metricKey, value: input.value });
      return { ok: true as const, id };
    }),
});

export const runTelemetryUseCases = [listRuns, listRunSpans, getRunDag, listRunMetrics, recordRunMetric] as const;
