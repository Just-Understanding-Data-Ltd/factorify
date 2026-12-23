import { Schema } from "effect";
import { QueueCreateInputSchema, QueuePushBodySchema, TopicProposalInputSchema } from "../schemas";
import { contract, QueryText, SPENDS, WRITE } from "./contract";

const QueueIdInput = Schema.Struct({ queueId: Schema.String });

export const listQueues = contract({
  id: "queues.list",
  summary: "List every queue: how many of its runs run now and how many may (limit), whether that limit adapts, its status and spend cap.",
  details: "With `[adaptive_queues]` on, `adapting` is true, `limit` moves between `min_concurrency` and `max_concurrency`, and `last_signal` says why it last came down. Otherwise `limit` is `max_concurrency`.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/queues" },
  input: Schema.Struct({}),
});

export const createQueue = contract({
  id: "queues.create",
  summary: "Create a queue, or update one, and write it to config.toml. Omitted fields keep their current values.",
  details: "A new queue has no spend cap unless `spendCapMillicents` is given. Null removes the cap a queue has.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues", successStatus: 201 },
  input: QueueCreateInputSchema,
  effects: WRITE,
});

export const pushToQueue = contract({
  id: "queues.push",
  summary: "Push a batch of up to 500 items onto a queue as new runs of a factory.",
  details: "An item is skipped when a run of the factory had the same input, and `duplicateRunIds` names that run. A run that failed, timed out, was cancelled or was terminated does not count, so its input can be pushed again.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/queues/:queueId/push",
    otherStatuses: { 409: "A `runId` exists already with another factory, input or arm. Nothing was queued" },
  },
  input: Schema.Struct({ ...QueuePushBodySchema.fields, ...QueueIdInput.fields }),
  effects: SPENDS,
});

export const pushCsvToQueue = contract({
  id: "queues.pushCsv",
  summary: "Push a CSV of up to 500 rows (one run per data row, titled by its title, topic or name column) onto a queue.",
  details: "Every column is in the run's payload. Duplicates are skipped as in queues.push.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/push-csv", rawBodyField: "csv" },
  input: Schema.Struct({
    ...QueueIdInput.fields,
    csv: Schema.String.annotate({ contentMediaType: "text/csv" }),
    factoryId: Schema.String.annotate({ description: "The factory to make runs of." }),
    armId: QueryText("The arm the runs use. By default one is chosen for each run."),
  }),
  effects: SPENDS,
});

export const proposeTopics = contract({
  id: "queues.proposeTopics",
  summary: "Queue up to 500 proposed topics as runs, rejecting any already seen for the factory.",
  details: "A topic was seen when a run of the factory, or an earlier topic of the list, has the same title, whatever its upper and lower case. `rejected` says which.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/propose-topics" },
  input: Schema.Struct({ ...TopicProposalInputSchema.fields, ...QueueIdInput.fields }),
  effects: SPENDS,
});

export const pauseQueue = contract({
  id: "queues.pause",
  summary: "Pause a queue until an operator resumes it.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/pause" },
  input: QueueIdInput,
  effects: WRITE,
});

export const resumeQueue = contract({
  id: "queues.resume",
  summary: "Resume a paused or draining queue.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/resume" },
  input: QueueIdInput,
  effects: WRITE,
});

export const drainQueue = contract({
  id: "queues.drain",
  summary: "Mark a queue as draining, so it winds down its work.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/drain" },
  input: QueueIdInput,
  effects: WRITE,
});

export const contracts = [listQueues, createQueue, pushToQueue, pushCsvToQueue, proposeTopics, pauseQueue, resumeQueue, drainQueue] as const;
