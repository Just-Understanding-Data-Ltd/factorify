import { Schema } from "effect";
import {
  ChildWorkflowSpawnInputSchema,
  RunActivityUpsertInputSchema,
  RunControlInputSchema,
  RunResumeInputSchema,
} from "../schemas-execution";
import { contract, DELETE, QueryWholeNumber, SPENDS, WRITE } from "./contract";

export const RunIdInput = Schema.Struct({ runId: Schema.String });

export const getRun = contract({
  id: "runs.get",
  summary: "Read one run with its artifacts, metrics, sessions, spans, recent events, activities and messages.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId" },
  input: RunIdInput,
});

export const getRunHierarchy = contract({
  id: "runs.hierarchy",
  summary: "Read a run's sub-workflow tree, breadcrumb, journal, activities, events, transcript, signals and pending approvals.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/runs/:runId/hierarchy" },
  input: Schema.Struct({
    runId: Schema.String,
    /** Events to include, clamped to 10..1000 (default 500). */
    eventLimit: QueryWholeNumber(500),
    /** Narrow the transcript and stream items to one session. */
    sessionId: Schema.optional(Schema.String),
  }),
});

export const listRunEntries = contract({
  id: "runs.entries",
  summary: "List what a run's typed workflow has done and waits for, in the order it started, with the entries it was sent back past.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/entries" },
  input: RunIdInput,
});

export const reviewRun = contract({
  id: "runs.review",
  summary: "Read everything a person needs to judge a run: its input, files, steps and scores, the review that waits, what was said before, a result to compare it with, and the review page's settings.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/review" },
  input: RunIdInput,
});

export const diagnoseRun = contract({
  id: "runs.diagnose",
  summary: "Say in plain words why a run is where it is: what it waits for, what keeps it from running or why it failed, and what to do about it.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/diagnosis" },
  input: RunIdInput,
});

export const listWaitingReviews = contract({
  id: "runs.reviews",
  summary: "List the runs that wait for a person to decide, the longest first, with their score and the steps each may be sent back to.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/reviews" },
  input: Schema.Struct({ factoryId: Schema.optional(Schema.String) }),
});

export const spawnChildRun = contract({
  id: "runs.spawnChild",
  summary: "Spawn a sub-workflow run under a parent run's step.",
  auth: "tailscale-operator",
  // The body's runId names the child, so the parent's path parameter has its own name.
  http: { method: "POST", path: "/v1/runs/:parentRunId/children", successStatus: 201 },
  input: Schema.Struct({ parentRunId: Schema.String, ...ChildWorkflowSpawnInputSchema.fields }),
  effects: SPENDS,
});

export const listRunActivities = contract({
  id: "runs.listActivities",
  summary: "List a run's activities, optionally for one step, also grouped by step.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/activities" },
  input: Schema.Struct({ runId: Schema.String, stageId: Schema.optional(Schema.String) }),
});

export const recordRunActivity = contract({
  id: "runs.recordActivity",
  summary: "Record or update one attempt of an activity a worker ran for a run's step.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/runs/:runId/activities" },
  input: Schema.Struct({ ...RunActivityUpsertInputSchema.fields, ...RunIdInput.fields }),
  effects: WRITE,
});

export const listRunAttachments = contract({
  id: "runs.listAttachments",
  summary: "List the images and clips uploaded to a run, with the URL each is served at.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/attachments" },
  input: RunIdInput,
});

export const resumeRun = contract({
  id: "runs.resume",
  summary: "Resume a run from one of its steps (without one it carries on where it failed), or fork its agent session, optionally with a prompt and attachments.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/runs/:runId/resume" },
  input: Schema.Struct({ ...RunResumeInputSchema.fields, ...RunIdInput.fields }),
  effects: { ...SPENDS, destructive: true },
});

export const cancelRun = contract({
  id: "runs.cancel",
  summary:
    "Cancel a run: at once when no worker holds it, otherwise by a durable request that ends it cancelled when its attempt completes.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/runs/:runId/cancel",
    status: ({ status }: { readonly status: "cancelled" | "cancel_requested" }) => (status === "cancelled" ? 200 : 202),
  },
  input: Schema.Struct({ ...RunControlInputSchema.fields, ...RunIdInput.fields }),
  effects: DELETE,
});

export const terminateRun = contract({
  id: "runs.terminate",
  summary: "Terminate an open run at once and take it off its worker, whose later completion is refused.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/runs/:runId/terminate" },
  input: Schema.Struct({ ...RunControlInputSchema.fields, ...RunIdInput.fields }),
  effects: DELETE,
});

export const contracts = [
  getRun,
  getRunHierarchy,
  listRunEntries,
  reviewRun,
  diagnoseRun,
  listWaitingReviews,
  spawnChildRun,
  listRunActivities,
  recordRunActivity,
  listRunAttachments,
  resumeRun,
  cancelRun,
  terminateRun,
] as const;
