import { Schema } from "effect";
import { QueueCreateInputSchema, QueuePushBodySchema, TopicProposalInputSchema } from "../schemas";
import { contract, SPENDS, WRITE } from "./contract";

const QueueIdInput = Schema.Struct({ queueId: Schema.String });

export const listQueues = contract({
  id: "queues.list",
  summary: "List every queue: how many of its runs run now and how many may (limit), whether that limit adapts, its status and spend cap.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/queues" },
  input: Schema.Struct({}),
});

export const createQueue = contract({
  id: "queues.create",
  summary: "Create a queue, or update one, and write it to config.toml. Omitted fields keep their current values.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues", successStatus: 201 },
  input: QueueCreateInputSchema,
  effects: WRITE,
});

export const pushToQueue = contract({
  id: "queues.push",
  summary: "Push a batch of items onto a queue as new runs of a factory.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/push" },
  input: Schema.Struct({ ...QueuePushBodySchema.fields, ...QueueIdInput.fields }),
  effects: SPENDS,
});

export const pushCsvToQueue = contract({
  id: "queues.pushCsv",
  summary: "Push a CSV (one run per data row, titled by its title, topic or name column) onto a queue.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/queues/:queueId/push-csv", rawBodyField: "csv" },
  input: Schema.Struct({
    ...QueueIdInput.fields,
    csv: Schema.String,
    factoryId: Schema.optional(Schema.String),
    armId: Schema.optional(Schema.String),
  }),
  effects: SPENDS,
});

export const proposeTopics = contract({
  id: "queues.proposeTopics",
  summary: "Queue proposed topics as runs, rejecting any already seen for the factory.",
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
