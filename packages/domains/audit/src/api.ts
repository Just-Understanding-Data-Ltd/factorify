/** The parts of this domain that are safe in a browser. */
import { Schema } from "effect";

export const AlertSchema = Schema.Struct({
  id: Schema.String,
  dedupe_key: Schema.String,
  kind: Schema.String,
  severity: Schema.String,
  title: Schema.String,
  detail: Schema.String,
  from_address: Schema.String,
  /** 1 once an operator has seen it, and 0 before. */
  acknowledged: Schema.Finite,
  created_at: Schema.String,
});
export type Alert = typeof AlertSchema.Type;

/** What somebody did, or a worker or the control plane by itself. */
export const AuditLogRowSchema = Schema.Struct({
  id: Schema.String,
  actor: Schema.String,
  action: Schema.String,
  resource_type: Schema.String,
  resource_id: Schema.String,
  detail_json: Schema.String,
  created_at: Schema.String,
});
export type AuditLogRow = typeof AuditLogRowSchema.Type;
