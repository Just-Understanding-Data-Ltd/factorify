import { Schema } from "effect";
import { MetricIngestInputSchema } from "../schemas";
import { contract, QueryFlag, QueryWholeNumber } from "./contract";
import { RunIdInput } from "./runs";

export const listRuns = contract({
  id: "runs.list",
  summary: "Page through runs, newest first, filtered by factory, status, bucket, stage, parent or text.",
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

export const getRunDag = contract({
  id: "runs.getDag",
  summary: "Read a run with its factory's stages, workflow journal, sessions and spans, to draw its DAG.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/dag" },
  input: RunIdInput,
});

export const listRunMetrics = contract({
  id: "runs.listMetrics",
  summary: "List the outcome metrics recorded against a run.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/metrics" },
  input: RunIdInput,
});

/** The metric that is the run's own score, 0 to 100: recording it scores the run, whether or not a stage did. */
export const SCORE_METRIC = "score";

export const recordRunMetric = contract({
  id: "runs.recordMetric",
  summary: "Record an outcome metric (views, conversion) against a run and its arm. The metric `score`, 0 to 100, scores the run itself.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/runs/:runId/metrics", successStatus: 201 },
  input: Schema.Struct({ ...MetricIngestInputSchema.fields, ...RunIdInput.fields }),
});

export const runTelemetryContracts = [listRuns, listRunSpans, getRunDag, listRunMetrics, recordRunMetric] as const;