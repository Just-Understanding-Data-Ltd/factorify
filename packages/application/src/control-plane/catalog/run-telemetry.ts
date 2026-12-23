import { OtlpExportSchema, RunMetricSchema, RunSpanSchema } from "@domains/factory-runs/api";
import { Schema } from "effect";
import { MetricIngestInputSchema } from "../schemas";
import { contract, PageEndFields, QueryCursor, QueryFlag, QueryText, QueryWholeNumber, WRITE } from "./contract";
import { RunFields, RunIdInput } from "./runs";

export const listRuns = contract({
  id: "runs.list",
  summary: "Page through runs, newest first, filtered by factory, status, bucket, step, parent or text.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs" },
  input: Schema.Struct({
    factoryId: QueryText("Only the runs of this factory."),
    status: QueryText("Only runs of this status, such as queued, running, sleeping, waiting-human-review, passed or failed."),
    bucket: QueryText(
      "One group of the review queue: human-approval (waits for a person), unjudged (passed, and nobody has judged it), in-flight, queued, paused (or ended without passing), passed or all.",
    ),
    stage: QueryText("Only runs at this step."),
    search: QueryText("Text in the title, the id or the step."),
    cursor: QueryCursor,
    parentRunId: QueryText("Only the child runs of this run."),
    rootsOnly: QueryFlag("true for only runs that no other run started."),
    unannotatedOnly: QueryFlag("true for only runs that nobody has judged."),
    onlyDisagreements: QueryFlag("true for only runs about which a person and the judge disagree."),
    limit: QueryWholeNumber(50, "How many, up to 200."),
  }),
  output: Schema.Struct({
    runs: Schema.Array(Schema.Struct({ ...RunFields, child_count: Schema.Finite })),
    totalCount: Schema.Finite,
    ...PageEndFields,
  }),
});

export const listRunSpans = contract({
  id: "runs.listSpans",
  summary: "List a run's trace spans, also as an OTLP JSON export.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/spans" },
  input: Schema.Struct({ ...RunIdInput.fields, format: QueryText("otlp for an OpenTelemetry (OTLP) JSON export instead of a plain list.") }),
  output: Schema.Union([Schema.Struct({ runId: Schema.String, spans: Schema.Array(RunSpanSchema) }), OtlpExportSchema]),
});

export const listRunMetrics = contract({
  id: "runs.listMetrics",
  summary: "List the outcome metrics recorded against a run.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/metrics" },
  input: RunIdInput,
  output: Schema.Struct({ metrics: Schema.Array(RunMetricSchema) }),
});

export const recordRunMetric = contract({
  id: "runs.recordMetric",
  summary: "Record an outcome metric (views, conversion) against a run and its arm. The metric `score`, 0 to 100, scores the run itself.",
  details: "So a run can finish without a score and be scored later.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/runs/:runId/metrics", successStatus: 201 },
  input: Schema.Struct({ ...MetricIngestInputSchema.fields, ...RunIdInput.fields }),
  output: Schema.Struct({ ok: Schema.Literal(true), id: Schema.String }),
  effects: WRITE,
});

export const contracts = [listRuns, listRunSpans, listRunMetrics, recordRunMetric] as const;
