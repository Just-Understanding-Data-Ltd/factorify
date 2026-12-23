/**
 * What the studio shows about runs: the filtered run list, each run's spans (also as OTLP), its
 * workflow DAG with journal and sessions, and the outcome metrics recorded against it.
 */
import { Effect } from "effect";
import { correctArmReward } from "@factorify/bandit-arms";
import { findExternalRef, insertRunMetric, rescoreRun, settleRunReward, toOtlpExport } from "@factorify/factory-runs";
import { SCORE_METRIC } from "@factorify/sdk/factory-settings";
import { ControlPlaneError } from "../schemas";
import { fromDomainError, refuse, useCase } from "../use-case";
import * as contract from "../catalog/run-telemetry";
import { requireRun } from "./runs";

const HOUR_MS = 3_600_000;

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
  run: (deps, { runId: givenRunId, ref, ...input }) =>
    Effect.gen(function* () {
      const hasRunId = givenRunId !== undefined && givenRunId.trim() !== "";
      const hasRef = ref !== undefined;
      if (!hasRunId && !hasRef) return yield* refuse("bad_request", "Give either runId or ref");
      if (hasRunId && hasRef) return yield* refuse("bad_request", "Give either runId or ref, not both");

      const isScore = input.metricKey === SCORE_METRIC;
      if (isScore && !(input.value >= 0 && input.value <= 100)) {
        return yield* refuse("bad_request", "A run's score is a number from 0 to 100");
      }

      const { orm } = deps.db;
      const at = new Date().toISOString();
      const observedAt = input.observedAt ?? at;

      let resolvedRunId: string;
      let effectiveLagHours = input.lagHours;
      if (ref !== undefined) {
        const found = findExternalRef(orm, ref);
        if (!found) {
          return yield* new ControlPlaneError({
            code: "not_found",
            message: `External ref ${ref.system}/${ref.kind}/${ref.externalId} not found`,
          });
        }
        if (found.superseded_at !== null) {
          return yield* refuse(
            "conflict",
            `External ref ${ref.system}/${ref.kind}/${ref.externalId} was superseded after run "${found.run_id}" was rewound; refusing to credit its metrics to the new work`,
          );
        }
        resolvedRunId = found.run_id;
        if (effectiveLagHours === undefined) {
          const pubMs = Date.parse(found.published_at);
          const obsMs = Date.parse(observedAt);
          if (Number.isFinite(pubMs) && Number.isFinite(obsMs)) {
            effectiveLagHours = (obsMs - pubMs) / HOUR_MS;
          }
        }
      } else {
        resolvedRunId = givenRunId ?? "";
      }

      const run = yield* requireRun(deps.execRepo, resolvedRunId);
      const metricInput = {
        ...input,
        observedAt,
        ...(effectiveLagHours === undefined ? {} : { lagHours: effectiveLagHours }),
      };

      const id = yield* deps.db.withImmediateTx(() => {
        // Re-check inside the write transaction so a concurrent rewind cannot slip a metric onto superseded work.
        if (ref !== undefined) {
          const current = findExternalRef(orm, ref);
          if (!current) {
            return refuse("not_found", `External ref ${ref.system}/${ref.kind}/${ref.externalId} not found`);
          }
          if (current.superseded_at !== null) {
            return refuse(
              "conflict",
              `External ref ${ref.system}/${ref.kind}/${ref.externalId} was superseded after run "${current.run_id}" was rewound; refusing to credit its metrics to the new work`,
            );
          }
        }
        const of = { factoryId: run.factory_id, armId: run.arm_id };
        const recorded = insertRunMetric(orm, { runId: run.id, ...of, input: metricInput });
        if (isScore) rescoreRun(orm, { runId: run.id, score: input.value, at });
        const change = settleRunReward(orm, { runId: run.id, factoryId: run.factory_id, metricKey: input.metricKey });
        if (change !== 0) correctArmReward(orm, { ...of, change, at });
        return recorded;
      });
      if (id instanceof ControlPlaneError) return yield* id;

      yield* deps.instrumentation.emit({
        eventType: "metric_recorded",
        actor: "operator",
        runId: run.id,
        factoryId: run.factory_id,
        payload: {
          metricId: id,
          metricKey: input.metricKey,
          value: input.value,
          source: input.source,
          ...(ref ? { refSystem: ref.system, refKind: ref.kind, refExternalId: ref.externalId } : {}),
        },
      });
      deps.bus.emit("metric.recorded", { runId: run.id, metricKey: input.metricKey, value: input.value });
      return {
        ok: true as const,
        id,
        runId: run.id,
        ...(effectiveLagHours === undefined ? {} : { lagHours: effectiveLagHours }),
      };
    }),
});

export const runTelemetryUseCases = [listRuns, listRunSpans, listRunMetrics, recordRunMetric] as const;
