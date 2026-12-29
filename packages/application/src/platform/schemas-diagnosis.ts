/** What the diagnoses answer. Safe in a browser. */
import { Schema } from "effect";

/** One thing a diagnosis found, in plain words. */
const FindingSchema = Schema.Struct({
  /** What it is, for a program. */
  code: Schema.String,
  text: Schema.String,
  /** A line for each, when it is about several. */
  details: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What to do about it; absent when there is nothing to do but wait. */
  todo: Schema.optionalKey(Schema.String),
  since: Schema.optionalKey(Schema.String),
  /** When it is over by itself. */
  until: Schema.optionalKey(Schema.String),
});
export type Finding = typeof FindingSchema.Type;

/** Why a run is where it is. The findings to act on come first. */
export const RunDiagnosisSchema = Schema.Struct({
  run: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    factoryId: Schema.String,
    queueId: Schema.String,
    status: Schema.String,
    /** The step it is at, or waits at; empty before the first. */
    step: Schema.String,
    /** `name@version`, or null for a run from before workflows. */
    workflow: Schema.NullOr(Schema.String),
    attempts: Schema.Finite,
  }),
  findings: Schema.Array(FindingSchema),
});
export type RunDiagnosis = typeof RunDiagnosisSchema.Type;

/** Whether everything is set up. Something needs doing when a check has a `todo`. */
export const SystemDiagnosisSchema = Schema.Struct({
  version: Schema.String,
  pageBuilt: Schema.Boolean,
  checks: Schema.Array(FindingSchema),
  workers: Schema.Array(
    Schema.Struct({
      workerId: Schema.String,
      host: Schema.String,
      version: Schema.NullOr(Schema.String),
      status: Schema.String,
      lastHeartbeatAt: Schema.String,
    }),
  ),
  /** Null when there never was one. */
  lastBackupAt: Schema.NullOr(Schema.String),
  /** Every workflow, as `name@version`, that a run which is not over needs, and the online workers that have it. Absent from an older control plane. */
  workflowsInUse: Schema.optionalKey(Schema.Array(Schema.Struct({ workflow: Schema.String, runs: Schema.Finite, workers: Schema.Array(Schema.String) }))),
});
export type SystemDiagnosis = typeof SystemDiagnosisSchema.Type;

/** A review that waits for a person. */
const WaitingReviewSchema = Schema.Struct({
  approvalId: Schema.String,
  /** What its workflow calls it. */
  review: Schema.String,
  runId: Schema.String,
  title: Schema.String,
  factoryId: Schema.String,
  /** Null when nothing judged the run. */
  score: Schema.NullOr(Schema.Finite),
  passMark: Schema.Finite,
  /** How many hard blockers the judge says it fails. Absent from an older control plane. */
  blockers: Schema.optionalKey(Schema.Finite),
  since: Schema.String,
  /** What the run may be sent back to, in the order it was done. */
  steps: Schema.Array(Schema.String),
  /** Where it goes back to when nobody names a step; null when there is nothing before the review. */
  goesBackTo: Schema.NullOr(Schema.String),
  /** The workspace that its run belongs to; null when to none. Absent from an older control plane. */
  workspaceId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type WaitingReview = typeof WaitingReviewSchema.Type;

export const WaitingReviewsSchema = Schema.Struct({ reviews: Schema.Array(WaitingReviewSchema) });
