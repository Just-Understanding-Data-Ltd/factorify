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
  /** The factory and the run that it is about, where it is about one. */
  factory_id: Schema.NullOr(Schema.String),
  run_id: Schema.NullOr(Schema.String),
  /** 1 when it waits for a person to do something, and 0 when they are only told. */
  needs_you: Schema.Finite,
});
/** Whether an alert still waits for a person to do something. */
export const waitsForYou = ({ acknowledged, needs_you }: { readonly acknowledged: number; readonly needs_you: number }): boolean => acknowledged === 0 && needs_you === 1;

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

export * from "./outbound-webhook-schema";
