import { MetricIngestInputSchema, OtlpExportSchema, RunMetricSchema, RunSpanSchema, WorkspaceSummarySchema } from "@domains/factory-runs/api";
import { ExternalRefKeySchema } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { RunFields } from "../../platform/schemas";
import { contract, PageEndFields, QueryCursor, QueryFlag, QueryPageSize, QueryText, QueryWholeNumber, QueryWorkspace, RunIdInput, WRITE } from "../../platform/contract";

export const listRuns = contract({
  id: "runs.list",
  summary: "Page through runs, the newest or the best first, filtered by factory, workspace, status, bucket, step, parent or text.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs" },
  input: Schema.Struct({
    factoryId: QueryText("Only the runs of this factory."),
    workspaceId: QueryWorkspace,
    status: QueryText("Only runs of this status, such as queued, running, sleeping, waiting-human-review, passed or failed."),
    bucket: QueryText(
      "One group of the review queue: human-approval (waits for a person), unjudged (passed, and nobody has judged it), in-flight, queued, paused (or ended without passing), passed or all.",
    ),
    stage: QueryText("Only runs at this step."),
    search: QueryText("Text in the title, the id or the step."),
    order: QueryText("What comes first: newest, unless you say best, which begins with the highest score and ends with the runs that have none."),
    cursor: QueryCursor,
    parentRunId: QueryText("Only the child runs of this run."),
    rootsOnly: QueryFlag("true for only runs that no other run started."),
    unannotatedOnly: QueryFlag("true for only runs that nobody has judged."),
    onlyDisagreements: QueryFlag("true for only runs about which a person and the judge disagree."),
    limit: QueryPageSize(50),
  }),
  output: Schema.Struct({
    /** An older control plane says neither how far a run has come, nor how long it took, nor how many there are of each status. */
    runs: Schema.Array(
      Schema.Struct({
        ...RunFields,
        child_count: Schema.Finite,
        started_at: Schema.optionalKey(
          Schema.NullOr(Schema.String).annotate({ description: "When a worker first took the run up. Null when none has, or once its history was cleaned up." }),
        ),
        worked_ms: Schema.optionalKey(
          Schema.NullOr(Schema.Finite).annotate({ description: "How long workers have had it, in the attempts that are over. Its waits are left out." }),
        ),
        working_since: Schema.optionalKey(Schema.NullOr(Schema.String).annotate({ description: "Since when a worker has it now. Null when none has." })),
        step_count: Schema.optionalKey(Schema.Finite.annotate({ description: "How many steps, waits and reviews it has begun, less those that were taken back." })),
        usual_step_count: Schema.optionalKey(
          Schema.NullOr(Schema.Finite).annotate({ description: "How many the last run of its factory took that passed. Null when nobody knows." }),
        ),
      }),
    ),
    totalCount: Schema.Finite,
    statusCounts: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Finite).annotate({ description: "How many runs of each status the other filters find, whichever status was asked for." }),
    ),
    ...PageEndFields,
  }),
});

const MOST_WORKSPACES = 1000;

export const listWorkspaces = contract({
  id: "workspaces.list",
  summary: "List the workspaces that runs belong to, with how many runs each has, how many are under way and how many wait for a person.",
  details:
    "A workspace is the name that whoever starts a run gives with `workspaceId`: there is nothing to create, and one is listed from its first run on. " +
    "The one of the newest run comes first. `totalCount` says how many there are when `limit` left some out, and `runsWithoutWorkspace` how many runs belong to none. " +
    "The runs of Factorify's own factories are left out.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/workspaces" },
  input: Schema.Struct({ limit: QueryWholeNumber(200, `How many, up to ${MOST_WORKSPACES}.`, MOST_WORKSPACES) }),
  output: Schema.Struct({
    workspaces: Schema.Array(WorkspaceSummarySchema),
    totalCount: Schema.Finite,
    runsWithoutWorkspace: Schema.Finite,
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
  details:
    "So a run can finish without a score and be scored later. Name the run by its `runId`, or by the `ref` of something it made in another system. `lagHours` then counts from when that was published, unless you give it. A reward goes by the latest number of each metric name, whichever `ref` it was of, so what a run made in two systems needs two names.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/metrics",
    alsoAt: "/v1/runs/:runId/metrics",
    successStatus: 201,
    otherStatuses: { 409: "A rewind set aside what `ref` names, so this says nothing about what the run made since" },
  },
  input: Schema.Struct({ ...MetricIngestInputSchema.fields, runId: Schema.optional(Schema.String), ref: Schema.optional(ExternalRefKeySchema) }),
  output: Schema.Struct({ ok: Schema.Literal(true), id: Schema.String, runId: Schema.String, lagHours: Schema.optionalKey(Schema.Finite) }),
  effects: WRITE,
});

export const contracts = [listRuns, listWorkspaces, listRunSpans, listRunMetrics, recordRunMetric] as const;
