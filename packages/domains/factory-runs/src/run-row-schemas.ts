/** What hangs on a run, as the control plane serves it. The identifier is its name in the API reference. */
import { Schema } from "effect";

export const RunMetricSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  factory_id: Schema.String,
  arm_id: Schema.String,
  metric_key: Schema.String,
  value: Schema.Finite,
  unit: Schema.String,
  source: Schema.String,
  observed_at: Schema.String,
  lag_hours: Schema.NullOr(Schema.Finite),
  tags_json: Schema.String,
}).annotate({ identifier: "RunMetric" });
