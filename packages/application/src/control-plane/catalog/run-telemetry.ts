import { Schema } from "effect";
import { MetricRecordInputSchema } from "../schemas";
import { contract, QueryFlag, QueryWholeNumber } from "./contract";
import { RunIdInput } from "./runs";

export const listRuns = contract({
  id: "runs.list",
  summary: "Page through runs, newest first, filtered by factory, status, bucket, step, parent or text.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs" },
  input: Schema.Struct({
    factoryId: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
    bucket: Schema.optional(Schema.String),
    stage: Schema.optional(Schema.String),
    search: Schema.optional(Schema.String),
    cursor: Schema.optional(Schema.String),
    parentRunId: Schema.optional(Schema.String),
    rootsOnly: QueryFlag,
    unannotatedOnly: QueryFlag,
    onlyDisagreements: QueryFlag,
    limit: QueryWholeNumber(50),
  }),
});

export const listRunSpans = contract({
  id: "runs.listSpans",
  summary: "List a run's trace spans; `format=otlp` returns them as an OTLP JSON export.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/spans" },
  input: Schema.Struct({ ...RunIdInput.fields, format: Schema.optional(Schema.String) }),
});

export const listRunMetrics = contract({
  id: "runs.listMetrics",
  summary: "List the outcome metrics recorded against a run.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/metrics" },
  input: RunIdInput,
});

export const recordRunMetric = contract({
  id: "runs.recordMetric",
  summary: "Record an outcome metric against a run (by runId or external ref) and its arm. The metric `score`, 0 to 100, scores the run itself.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/metrics", successStatus: 201 },
  input: MetricRecordInputSchema,
});

export const runTelemetryContracts = [listRuns, listRunSpans, listRunMetrics, recordRunMetric] as const;