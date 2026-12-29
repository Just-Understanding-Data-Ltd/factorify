/**
 * What the studio shows about runs: the filtered run list, each run's spans (also as OTLP), its
 * workflow DAG with journal and sessions, and the outcome metrics recorded against it.
 */
import { Effect } from "effect";
import {
  type FactoryRunRow,
  findExternalRef,
  findRunRow,
  countedArm,
  hoursBetween,
  insertRunMetric,
  isRunBucket,
  isRunOrder,
  isRunStatus,
  MAX_CLOCK_SKEW_MS,
  nameOfRef,
  rescoreRun,
  RUN_BUCKETS,
  RUN_ORDERS,
  RUN_STATUSES,
  toOtlpExport,
} from "@domains/factory-runs";
import { ControlPlaneError, type ControlPlaneSqlite, inTransaction } from "@factorify/runtime";
import { SCORE_METRIC } from "@factorify/sdk/factory-settings";
import type { ExternalRefKey } from "@factorify/sdk/protocol";
import { namedWorkspace } from "../../platform/contract";
import { keysetPage, readKeysetCursor } from "../../platform/db/keyset";
import { settleReward } from "../../workflows/settle-reward";
import { refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";

export const listRuns = useCase({
  ...contract.listRuns,
  deps: ["runList"],
  run: (deps, { cursor, limit, ...input }) =>
    Effect.gen(function* () {
      // An empty query value asks for nothing.
      const bucket = input.bucket || undefined;
      const status = input.status || undefined;
      const order = input.order || undefined;
      if (bucket !== undefined && !isRunBucket(bucket)) return yield* refuse("bad_request", `Unknown queue bucket "${bucket}" (allowed: ${RUN_BUCKETS.join(", ")})`);
      if (status !== undefined && !isRunStatus(status)) return yield* refuse("bad_request", `Unknown run status "${status}" (allowed: ${RUN_STATUSES.join(", ")})`);
      if (order !== undefined && !isRunOrder(order)) return yield* refuse("bad_request", `Unknown order "${order}" (allowed: ${RUN_ORDERS.join(", ")})`);
      const after = yield* readKeysetCursor(cursor, "Invalid keyset cursor on /v1/runs");
      const { runs: found, ...counts } = yield* deps.runList.page({ ...input, workspaceId: namedWorkspace(input.workspaceId), bucket, order, after, limit });
      const { items: runs, ...page } = keysetPage(found, limit);
      return { runs, ...page, ...counts };
    }),
});

export const listWorkspaces = useCase({
  ...contract.listWorkspaces,
  deps: ["runList"],
  run: (deps, { limit }) => deps.runList.workspaces(limit),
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

interface Measured {
  readonly run: FactoryRunRow;
  /** What was measured, and when that was published, if a `ref` names it. */
  readonly published?: { readonly name: string; readonly at: string } | undefined;
}

const measuredRun = (db: ControlPlaneSqlite, runId: string, published?: Measured["published"]): Measured | ControlPlaneError => {
  const run = findRunRow(db, runId);
  return run ? { run, published } : refuse("not_found", `Run "${runId}" not found`);
};

/** What a number is about: the run that is named, or the one that made what `ref` names. */
const findMeasured = (
  db: ControlPlaneSqlite,
  { runId, ref }: { readonly runId?: string | undefined; readonly ref?: ExternalRefKey | undefined },
): Measured | ControlPlaneError => {
  if (runId !== undefined && ref === undefined) return measuredRun(db, runId);
  if (runId !== undefined || ref === undefined) return refuse("bad_request", "Name the run by its `runId` or by a `ref`, and not by both");
  const made = findExternalRef(db, ref);
  if (!made) return refuse("not_found", `There is no external ref ${nameOfRef(ref)}`);
  return made.superseded_at === null
    ? measuredRun(db, made.run_id, { name: nameOfRef(ref), at: made.published_at })
    : refuse("conflict", `Run "${made.run_id}" was sent back after it had published ${nameOfRef(ref)}, so a metric of that does not count for what the run made since`);
};

/** Why it cannot have been measured then, if so: a time that has yet to come would count before every later one for good. Clocks may differ a little. */
const refuseTime = (observedAt: string, now: string, { published }: Measured): ControlPlaneError | undefined => {
  const measured = Date.parse(observedAt);
  if (measured > Date.parse(now) + MAX_CLOCK_SKEW_MS) return refuse("bad_request", `Nothing can have been measured at ${observedAt} yet: it is ${now}`);
  return published && measured < Date.parse(published.at) - MAX_CLOCK_SKEW_MS
    ? refuse("bad_request", `It was measured at ${observedAt}, before ${published.name} was published at ${published.at}`)
    : undefined;
};

export const recordRunMetric = useCase({
  ...contract.recordRunMetric,
  deps: ["db", "instrumentation", "bus"],
  run: (deps, { runId: named, ref, ...given }) =>
    Effect.gen(function* () {
      const { metricKey, value, source } = given;
      const isScore = metricKey === SCORE_METRIC;
      if (isScore && !(value >= 0 && value <= 100)) return yield* refuse("bad_request", "A run's score is a number from 0 to 100");
      const { id, runId, factoryId, lagHours } = yield* inTransaction(deps.db.orm, (tx) => {
        const measured = findMeasured(tx, { runId: named, ref });
        if (measured instanceof ControlPlaneError) return measured;
        const { run, published } = measured;
        const at = new Date().toISOString();
        const observedAt = given.observedAt ?? at;
        const refusal = refuseTime(observedAt, at, measured);
        if (refusal) return refusal;
        const input = { ...given, observedAt, lagHours: given.lagHours ?? (published && hoursBetween(published.at, observedAt)) };
        const recorded = insertRunMetric(tx, { runId: run.id, factoryId: run.factory_id, armId: countedArm(run), input });
        if (isScore) rescoreRun(tx, { runId: run.id, score: value, at });
        settleReward(tx, run, { at, metricKey });
        return { id: recorded, runId: run.id, factoryId: run.factory_id, lagHours: input.lagHours };
      });
      yield* deps.instrumentation.emit({
        eventType: "metric_recorded",
        actor: "operator",
        runId,
        factoryId,
        payload: { metricId: id, metricKey, value, source, ...(ref ? { refSystem: ref.system, refKind: ref.kind, refExternalId: ref.externalId } : {}) },
      });
      deps.bus.emit("metric.recorded", { runId, metricKey, value });
      return { ok: true as const, id, runId, ...(lagHours === undefined ? {} : { lagHours }) };
    }),
});

export const runTelemetryUseCases = [listRuns, listWorkspaces, listRunSpans, listRunMetrics, recordRunMetric] as const;
