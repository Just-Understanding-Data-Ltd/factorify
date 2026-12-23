/** The parts of this domain that are safe in a browser. */
import { Schema } from "effect";

/** What a claimed run may spend, which its worker checks before every paid call. */
export const ClaimSpendLimitsSchema = Schema.Struct({
  /** [spend] per_run_max_millicents; null for no cap. */
  perRunMaxMillicents: Schema.NullOr(Schema.Finite),
  /** [spend] allowed_billed_providers; empty allows every provider. */
  allowedBilledProviders: Schema.Array(Schema.String),
  /** What the run had already cost, over every earlier attempt, when it was claimed. */
  runSpentMillicents: Schema.Finite,
});
export type ClaimSpendLimits = typeof ClaimSpendLimitsSchema.Type;

export const SpendSummarySchema = Schema.Struct({
  /** What was billed since the UTC day began. */
  dailyUtcMillicents: Schema.Finite,
  /** What was billed in all. */
  totalMillicents: Schema.Finite,
  /** What each provider cost, the most first. Only what is `billed` was paid for: the rest a subscription covers. */
  byProvider: Schema.Array(Schema.Struct({ provider_id: Schema.String, cost_kind: Schema.String, total_millicents: Schema.Finite })),
});
