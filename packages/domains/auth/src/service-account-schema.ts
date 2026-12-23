import { Schema } from "effect";

/** An account as anyone may see it: never its token's hash. */
export const ServiceAccountSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  role: Schema.Literals(["operator", "worker"]),
  created_at: Schema.String,
  /** It moves at most once a minute. */
  last_used_at: Schema.NullOr(Schema.String),
  revoked_at: Schema.NullOr(Schema.String),
}).annotate({ identifier: "ServiceAccount" });
export type ServiceAccount = typeof ServiceAccountSchema.Type;
