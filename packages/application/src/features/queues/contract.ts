import { QueueSaturationReportSchema, QueueSchema } from "@domains/queues/api";
import { Schema } from "effect";
import { MAX_BATCH_ITEMS, QueueCreateInputSchema, QueuePushBodySchema, RunWorkspace, TopicProposalInputSchema } from "../../platform/schemas";
import { contract, QueryText, QueryWholeNumber, SPENDS, WORKSPACE_SPENT, WRITE } from "../../platform/contract";

const QueueIdInput = Schema.Struct({ queueId: Schema.String });
const QueueStatusChanged = Schema.Struct({ ok: Schema.Literal(true), queueId: Schema.String, status: Schema.Literals(["active", "paused", "draining"]) });
const RunsPushed = Schema.Struct({
  ok: Schema.Literal(true),
  /** The ids of the new runs. */
  enqueued: Schema.Array(Schema.String),
  skippedDuplicates: Schema.Finite,
  /** The existing run each skipped item matched, in item order. */
  duplicateRunIds: Schema.Array(Schema.String),
});

export const listQueues = contract({
  id: "queues.list",
  summary: "List every queue: how many of its runs run now and how many may (limit), whether that limit adapts, its status and spend cap.",
  details: "With `[adaptive_queues]` on, `adapting` is true, `limit` moves between `min_concurrency` and `max_concurrency`, and `last_signal` says why it last came down. Otherwise `limit` is `max_concurrency`.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/queues" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    queues: Schema.Array(
      Schema.Struct({
        ...QueueSchema.fields,
        running: Schema.Finite,
        /** Absent from an older control plane. */
        queued: Schema.optionalKey(Schema.Finite),
        adapting: Schema.Boolean,
        /** How many may run at once now: `max_concurrency`, or less while the limit adapts or the same failure keeps coming back. */
        limit: Schema.Finite,
      }),
    ),
  }),
});

export const createQueue = contract({
  id: "queues.create",
  summary: "Create a queue, or update one, and write it to config.toml. Omitted fields keep their current values.",
  details: "A new queue has no spend cap unless `spendCapMillicents` is given. Null removes the cap a queue has.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues", successStatus: 201 },
  input: QueueCreateInputSchema,
  output: Schema.Struct({
    ok: Schema.Literal(true),
    queue: QueueSchema,
    configSynced: Schema.Literal(true),
    /** The file it was written to. */
    configPath: Schema.String,
  }),
  effects: WRITE,
});

export const pushToQueue = contract({
  id: "queues.push",
  summary: `Push a batch of up to ${MAX_BATCH_ITEMS} items onto a queue as new runs of a factory.`,
  details: "An item is skipped when a run of the factory had the same title and input, and `duplicateRunIds` names that run. A run that failed, timed out, was cancelled or was terminated does not count, so its input can be pushed again. One input that the factory cannot take refuses the whole batch: `input` of factories.get says what it takes. With `workspaceId` the runs belong to that workspace, and only its own runs count as duplicates.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/queues/:queueId/push",
    otherStatuses: { 402: WORKSPACE_SPENT, 409: "A `runId` exists already with another factory, title, input, arm or workspace. Nothing was queued" },
  },
  input: Schema.Struct({ ...QueuePushBodySchema.fields, ...QueueIdInput.fields }),
  output: RunsPushed,
  effects: SPENDS,
});

export const pushCsvToQueue = contract({
  id: "queues.pushCsv",
  summary: `Push a CSV of up to ${MAX_BATCH_ITEMS} rows (one run per data row, titled by its title, topic or name column) onto a queue.`,
  details:
    "The first comma, semicolon or tab in the first line is what separates the columns. A heading names a field of the workflow's input whatever its case. Every column is in the run's payload: as text, or where the workflow takes no text there, as the number, the true or false or the JSON that is written, and an empty cell is left out. Duplicates are skipped and inputs are checked as in queues.push.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/push-csv", rawBodyField: "csv", otherStatuses: { 402: WORKSPACE_SPENT } },
  input: Schema.Struct({
    ...QueueIdInput.fields,
    csv: Schema.String.annotate({ contentMediaType: "text/csv" }),
    factoryId: Schema.String.annotate({ description: "The factory to make runs of." }),
    armId: QueryText("The arm the runs use. By default one is chosen for each run."),
    workspaceId: RunWorkspace,
  }),
  output: RunsPushed,
  effects: SPENDS,
});

export const proposeTopics = contract({
  id: "queues.proposeTopics",
  summary: `Queue up to ${MAX_BATCH_ITEMS} proposed topics as runs, rejecting any already seen for the factory.`,
  details: "A topic was seen when a run of the factory, or an earlier topic of the list, has the same title, whatever its upper and lower case. `rejected` says which. The inputs of the others are checked as in queues.push.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/propose-topics", otherStatuses: { 402: WORKSPACE_SPENT } },
  input: Schema.Struct({ ...TopicProposalInputSchema.fields, ...QueueIdInput.fields }),
  output: Schema.Struct({
    ok: Schema.Literal(true),
    queueId: Schema.String,
    accepted: Schema.Array(Schema.Struct({ runId: Schema.String, title: Schema.String, topicHash: Schema.String })),
    rejected: Schema.Array(
      Schema.Struct({
        title: Schema.String,
        reason: Schema.Literals(["duplicate_existing", "duplicate_in_batch"]),
        /** The run that has it, unless it is in the same list twice. */
        existingRunId: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  effects: SPENDS,
});

export const pauseQueue = contract({
  id: "queues.pause",
  summary: "Pause a queue until an operator resumes it.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/pause" },
  input: QueueIdInput,
  output: QueueStatusChanged,
  effects: WRITE,
});

export const resumeQueue = contract({
  id: "queues.resume",
  summary: "Resume a paused or draining queue.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/resume" },
  input: QueueIdInput,
  output: QueueStatusChanged,
  effects: WRITE,
});

export const drainQueue = contract({
  id: "queues.drain",
  summary: "Mark a queue as draining, so it winds down its work.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/drain" },
  input: QueueIdInput,
  output: QueueStatusChanged,
  effects: WRITE,
});

export const queueSaturation = contract({
  id: "queues.saturation",
  summary: "Report host GPU/CPU/RAM utilisation, worker resource queues, intake queue shares, and watermark replenishment deficits.",
  details: "Computes fair round-robin top-up counts per active intake queue so GPU and resource workers stay fed without piling onto paused, draining, or Andon-slowed queues.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/queues/saturation" },
  input: Schema.Struct({
    watermark: QueryWholeNumber(4, "Target active plus queued depth per intake queue.", 100),
  }),
  output: QueueSaturationReportSchema,
});

export const contracts = [listQueues, queueSaturation, createQueue, pushToQueue, pushCsvToQueue, proposeTopics, pauseQueue, resumeQueue, drainQueue] as const;
