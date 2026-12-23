/**
 * What the studio shows about runs: the filtered run list, each run's spans (also as OTLP), its
 * workflow DAG with journal and sessions, and the outcome metrics recorded against it.
 */
import { Effect } from "effect";
import { correctArmReward } from "@domains/bandit-arms";
import { insertRunMetric, isRunBucket, rescoreRun, RUN_BUCKETS, settleRunReward, toOtlpExport } from "@domains/factory-runs";
import { SCORE_METRIC } from "@factorify/sdk/factory-settings";
import { keysetPage, readKeysetCursor } from "../db/keyset";
import { refuse, useCase } from "../use-case";
import * as contract from "../catalog/run-telemetry";
import { requireRun } from "./runs";

export const listRuns = useCase({
  ...contract.listRuns,
  deps: ["runList"],
  run: (deps, { cursor, ...input }) =>
    Effect.gen(function* () {
      const limit = Math.min(200, input.limit);
      // An empty query value asks for nothing.
      const bucket = input.bucket || undefined;
      if (bucket !== undefined && !isRunBucket(bucket)) return yield* refuse("bad_request", `Unknown queue bucket "${bucket}" (allowed: ${RUN_BUCKETS.join(", ")})`);
      const after = yield* readKeysetCursor(cursor, "Invalid keyset cursor on /v1/runs");
      const { runs: found, totalCount } = yield* deps.runList.page({ ...input, bucket, after, limit });
      const { items: runs, ...page } = keysetPage(found, limit);
      return { runs, ...page, totalCount };
    }),
});

export const listRunSpans = useCase({
  ...contract.listRunSpans,
  deps: ["runSpans"],
  run: (deps, { runId, format }) =>
    deps.runSpans.listForRun(runId).pipe(Effect.map((spans) => (format === "otlp" ? toOtlpExport(runId, spans) : { runId, spans }))),
});

export const listRunMetrics = useCase({
  ...contract.listRunMetrics,
  deps: ["runMetrics"],
  run: (deps, { runId }) => deps.runMetrics.listForRun(runId).pipe(Effect.map((metrics) => ({ metrics }))),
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
        payload: { metricKey: input.metricKey, value: input.value, source: input.source },
      });
      deps.bus.emit("metric.recorded", { runId, metricKey: input.metricKey, value: input.value });
      return { ok: true as const, id };
    }),
});

export const runTelemetryUseCases = [listRuns, listRunSpans, listRunMetrics, recordRunMetric] as const;
