/** The parts of this domain that are safe in a browser. */
import { Schema } from "effect";

export const QueueSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  min_concurrency: Schema.Finite,
  max_concurrency: Schema.Finite,
  cwnd: Schema.Finite,
  ssthresh: Schema.Finite,
  rtt_ewma_ms: Schema.NullOr(Schema.Finite),
  consecutive_failures: Schema.Finite,
  last_failure_sig: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
  spend_cap_millicents: Schema.NullOr(Schema.Finite),
  healthy_streak: Schema.Finite,
  shrunk_at: Schema.NullOr(Schema.String),
  last_signal: Schema.NullOr(Schema.String),
});

/** Whether failures that keep coming back slow a queue to one run at a time. `repeatedFailures` is the operator's setting. */
export const isSlowed = ({ consecutive_failures }: { readonly consecutive_failures: number }, repeatedFailures: number): boolean =>
  consecutive_failures >= Math.max(1, repeatedFailures);

export {
  QueueSaturationReportSchema,
  QueueSaturationRowSchema,
  ResourceSaturationRowSchema,
  type QueueSaturationReport,
  type QueueSaturationRow,
  type ResourceSaturationRow,
} from "./saturation";
