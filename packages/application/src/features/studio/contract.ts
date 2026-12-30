import { Schema, Struct } from "effect";
import { AlertSchema, AuditLogRowSchema } from "@domains/audit/api";
import { ComponentSchema, RunFailuresSchema, RunFlowSchema, RunOutcomesSchema, StepTimeSchema, WaitingNowSchema } from "@domains/factory-runs/api";
import { SpendSummarySchema } from "@domains/spend/api";
import { ConfigWarningSchema, FactorifyConfigSchema } from "@factorify/config/schema";
import { calendarDay, CalendarDaySchema } from "../../platform/calendar";
import { contract, PageEndFields, QueryCursor, QueryPageSize, QueryText, QueryWorkspace, WRITE_IDEMPOTENT } from "../../platform/contract";
import { STEP_UNITS, THROUGHPUT_UNITS } from "./steps";

export const getConfig = contract({
  id: "config.get",
  summary: "Read the live configuration, without the paths of folders or other host-only settings, and what in config.toml does nothing.",
  details: "`warnings` lists each line of config.toml that does not count as it is written, and what counts instead.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/config" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    config: FactorifyConfigSchema.mapFields(Struct.omit(["controlPlane", "machines", "tidyFolders"])),
    warnings: Schema.Array(ConfigWarningSchema),
  }),
});

export const getRuntimeMetrics = contract({
  id: "metrics.runtime",
  summary: "Read the control plane's own request, event-loop and database metrics.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/metrics/runtime" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    runtime: Schema.Struct({
      uptimeSec: Schema.Finite,
      totalRequests: Schema.Finite,
      error4xxCount: Schema.Finite,
      error5xxCount: Schema.Finite,
      p50LatencyMs: Schema.Finite,
      p95LatencyMs: Schema.Finite,
      p99LatencyMs: Schema.Finite,
      rssMb: Schema.Finite,
      heapUsedMb: Schema.Finite,
      sqliteDbBytes: Schema.Finite,
      sqliteWalBytes: Schema.Finite,
      sseSubscribers: Schema.Finite,
    }),
  }),
});

export const getAnalytics = contract({
  id: "analytics.get",
  summary: "Count the runs in each bucket of the run list, and all of them: of every workspace, or of one.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/analytics" },
  input: Schema.Struct({ workspaceId: QueryWorkspace }),
  output: Schema.Struct({
    /** By the names that the run list takes as `bucket`, and `all`. */
    bucketCounts: Schema.Record(Schema.String, Schema.Finite),
  }),
});

const FiguresSchema = Schema.Struct({
  ...RunOutcomesSchema.fields,
  /** What was billed. What a subscription covers is not in it. */
  spentMillicents: Schema.Finite,
});

const PeriodSchema = Schema.Struct({
  ...FiguresSchema.fields,
  steps: Schema.Array(Schema.Struct({ start: Schema.String, ...FiguresSchema.fields })),
  /** When its last step ends. */
  end: Schema.String,
});

const Day = (description: string) => Schema.optional(CalendarDaySchema).annotate({ description });

export const getOutcomes = contract({
  id: "analytics.outcomes",
  summary: "Read what came of the runs in a range of days: how many passed and how many did not, their scores and what was billed.",
  details:
    "In all, and for every step of the range, also one in which nothing happened: hours for one or two days, days for up to 92, weeks that begin on Monday for up to a year, and months after that. " +
    "`compareFrom` and `compareTo` name other days to hold it against, in steps of as many days as those of the range. While the range is not over, the figures of `compared` stop as far into those days as `until` is into the range, and its steps are whole. " +
    "With `workspaceId`, only what came of the runs of that workspace, and what was billed for them.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/analytics/outcomes" },
  input: Schema.Struct({
    from: Day("The first day, such as 2026-12-17. By default the day of the first run."),
    to: calendarDay("The last day."),
    timeZone: Schema.String.annotate({ description: "Where the days begin and end, such as Europe/London." }),
    compareFrom: Day("The first of the days to compare with."),
    compareTo: Day("The last of them."),
    workspaceId: QueryWorkspace,
  }),
  output: Schema.Struct({
    /** How long a step is. */
    by: Schema.Literals(STEP_UNITS),
    /** Now, or the end of the range when it is over. */
    until: Schema.String,
    /** The pass marks of the factories whose runs the judge scored in the range, the lowest first. */
    passMarks: Schema.Array(Schema.Finite),
    range: PeriodSchema,
    compared: Schema.NullOr(PeriodSchema),
  }),
});

/** What went through in a time: in all, and in each of its steps, also one in which nothing happened. */
const FlowPeriodSchema = Schema.Struct({
  ...RunFlowSchema.fields,
  steps: Schema.Array(Schema.Struct({ start: Schema.String, ...RunFlowSchema.fields })),
  /** When its last step ends. */
  end: Schema.String,
});

const FactoryFlowPeriodSchema = Schema.Struct({
  ...FlowPeriodSchema.fields,
  /** The steps of the factory's workflow whose tries ended in that time, the one that took the most time of all first. */
  workflowSteps: Schema.Array(StepTimeSchema),
  /** The runs in `failed`, by the step they were at and by the cause, the most frequent first. At most 50 kinds. */
  failures: Schema.Array(RunFailuresSchema),
});

const flowOf = <Period extends Schema.Top>(period: Period) =>
  Schema.Struct({
    /** As it is when it is asked, whatever days are asked about. */
    now: WaitingNowSchema,
    range: period,
    /** The same for the days to compare with; null when none were named. */
    compared: Schema.NullOr(period),
  });

export const getThroughput = contract({
  id: "analytics.throughput",
  summary: "Read how much work went through each factory in a range of days, and through all together: runs started, finished, passed and failed, how long a run took and waited, each step of the workflow, and what waits now.",
  details:
    "For every hour of up to 7 days or every day of up to 92, also one in which nothing happened. Without `by`, hours for one or two days and days for more. " +
    "A run counts in the step in which it happened: it is started where a worker first took it up, and finished, passed or failed where that was, with the whole time it took. A run that was reopened and made again counts each time. " +
    "Work that waits for a person is `finished` and not `passed`, and the time a person takes is in neither `took` nor `waited`. " +
    "A run that another run started counts for its own factory. Factorify's own factories are left out. " +
    "With `workspaceId`, only the runs of that workspace count, in the figures and in what waits now. " +
    "A time is in milliseconds, and null where nobody recorded it: never 0. " +
    "`compareFrom` and `compareTo` name other days to hold the range against, as in `analytics.outcomes`: while the range is not over, the figures of `compared` stop as far into those days as `until` is into the range, and its steps are whole. " +
    "To see which factory became slower or fails more, hold `took`, `failed`, `workflowSteps` and `failures` of `range` against those of `compared`, and read in `steps` since when. " +
    "What the runs cost is in `economics.get`, their scores in `analytics.outcomes`, the time on the GPU and each component in `analytics.diagnostics`, and how busy the machines and queues are in `queues.saturation`.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/analytics/throughput" },
  input: Schema.Struct({
    from: Day("The first day, such as 2026-12-17. By default the last day, so that one day is read."),
    to: calendarDay("The last day."),
    timeZone: Schema.String.annotate({ description: "Where the days begin and end, such as Europe/London." }),
    by: Schema.optional(Schema.Literals(THROUGHPUT_UNITS)).annotate({ description: "How long a step is: hour or day." }),
    compareFrom: Day("The first of the days to compare with."),
    compareTo: Day("The last of them."),
    factoryId: QueryText("Only this factory."),
    workspaceId: QueryWorkspace,
  }),
  output: Schema.Struct({
    /** How long a step is. */
    by: Schema.Literals(THROUGHPUT_UNITS),
    /** Now, or the end of the range when it is over. */
    until: Schema.String,
    /** All factories together, or the one that was asked for. */
    all: flowOf(FlowPeriodSchema),
    /** Every factory that has a run which is not over, or of which something was recorded in the range or the days to compare with, by its id. */
    factories: Schema.Array(Schema.Struct({ factoryId: Schema.String, ...flowOf(FactoryFlowPeriodSchema).fields })),
  }),
});

/** What is known of the work besides its runs. */
const WorkDoneFields = {
  /** The time of the tries of steps that had the GPU or a part of it, of those that ended in the time. Null when no step that ended said what it takes of its worker: never 0 for that. */
  gpuMs: Schema.NullOr(Schema.Finite),
  /** What the tries of steps that ended in the time cost, in millicents, by what their workers said. */
  spentMillicents: Schema.Finite,
  /** `spentMillicents` for each run in `passed`. Null when none passed. */
  costPerPassedMillicents: Schema.NullOr(Schema.Finite),
  /** How each component did, the one that took the most time of all first. */
  components: Schema.Array(ComponentSchema),
};

export const getDiagnostics = contract({
  id: "analytics.diagnostics",
  summary: "Read where the work of each factory goes and where it fails, in a range of days and beside other days: its runs, each step, the time on the GPU, what a passed run cost, and every component by its kind.",
  details:
    "It is `analytics.throughput`, read in the same way and with the same figures of the runs, and beside them in `range` and `compared` of every factory and of all: `gpuMs`, `spentMillicents`, `costPerPassedMillicents` and `components`. " +
    "So how many runs started, finished, passed and failed, how many finished in an hour, how long a run took and waited, the steps of the workflow, the failures by step and cause, and what waits now are told as there, and no run is counted here that is not counted there. " +
    "A component is an activity that a run scheduled, the span of a step, or the span of a part that a step told of with `recordPart`. It is found by the kind that its record has, with the program and the model where somebody said them, so a new kind is there without anybody listing it. " +
    "One counts where it ended. What kept work answered is in `cacheHits` and in no other number. " +
    "Do not add the components up: a part with `within` \"step\" lies inside the time of its step, the kinds `step` and `eval` are the tries of `workflowSteps` taken together, and an `attempt` holds its steps. " +
    "`spentMillicents` is what the steps that ended in the time said they cost, whichever run they were of. For what a good unit of work cost with its rework and scrap, by the day its run started, ask `economics.get`. " +
    "A time is in milliseconds, and null where nobody recorded it: never 0. The steps of the range hold the runs alone.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/analytics/diagnostics" },
  input: getThroughput.input,
  output: Schema.Struct({
    /** How long a step is. */
    by: Schema.Literals(THROUGHPUT_UNITS),
    /** Now, or the end of the range when it is over. */
    until: Schema.String,
    /** All factories together, or the one that was asked for. */
    all: flowOf(Schema.Struct({ ...FlowPeriodSchema.fields, ...WorkDoneFields })),
    /** Every factory that has a run which is not over, or of which something was recorded in the range or the days to compare with, by its id. */
    factories: Schema.Array(Schema.Struct({ factoryId: Schema.String, ...flowOf(Schema.Struct({ ...FactoryFlowPeriodSchema.fields, ...WorkDoneFields })).fields })),
  }),
});

export const listAudit = contract({
  id: "audit.list",
  summary: "Page through the audit log, newest first, by keyset cursor.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/audit" },
  input: Schema.Struct({ cursor: QueryCursor, limit: QueryPageSize(30) }),
  output: Schema.Struct({ items: Schema.Array(AuditLogRowSchema), ...PageEndFields }),
});

export const getSpend = contract({
  id: "spend.get",
  summary: "Read what was billed today (UTC) and in all, the total of each provider, and the configured spend caps.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/spend" },
  input: Schema.Struct({}),
  output: Schema.Struct({ summary: SpendSummarySchema, caps: FactorifyConfigSchema.fields.spend }),
});

export const listAlerts = contract({
  id: "alerts.list",
  summary: "List what people were told of: what queues, runs and spend caps ran into, and what supervisors did.",
  details: "At most 100. Those that still wait for a person to do something (`needs_you`) come first, and otherwise the newest.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/alerts" },
  input: Schema.Struct({ factoryId: Schema.optional(Schema.String).annotate({ description: "Only what is about this factory." }) }),
  output: Schema.Struct({ alerts: Schema.Array(AlertSchema) }),
});

export const acknowledgeAlert = contract({
  id: "alerts.acknowledge",
  summary: "Acknowledge an alert so it stops showing as open.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/alerts/:alertId/ack" },
  input: Schema.Struct({ alertId: Schema.String }),
  output: Schema.Struct({ ok: Schema.Literal(true), id: Schema.String }),
  effects: WRITE_IDEMPOTENT,
});

export const acknowledgeAllAlerts = contract({
  id: "alerts.acknowledgeAll",
  summary: "Acknowledge every open alert.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/alerts/ack-all" },
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Literal(true), acknowledged: Schema.Finite.annotate({ description: "How many were open." }) }),
  effects: WRITE_IDEMPOTENT,
});

export const contracts = [getConfig, getRuntimeMetrics, getAnalytics, getOutcomes, getThroughput, getDiagnostics, listAudit, getSpend, listAlerts, acknowledgeAlert, acknowledgeAllAlerts] as const;
