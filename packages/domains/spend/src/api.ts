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

/** Whole millicents, of which 100,000 make a dollar. Null when nobody knows any of it, which does not make it free. */
const AmountSchema = Schema.NullOr(Schema.Finite);

/** The three ways to say what something cost. They are never added to each other. */
const MoneySchema = Schema.Struct({
  /** What was paid for it, as the ledger has it. */
  billed: AmountSchema,
  /** What it comes to at the prices that the providers name, whoever paid. What was paid is a part of it. */
  listPrice: AmountSchema,
  /** The time of your own machines. Nothing says yet what that costs. */
  machine: AmountSchema,
}).annotate({ identifier: "Money" });
export type Money = typeof MoneySchema.Type;

const CostSchema = Schema.Struct({
  ...MoneySchema.fields,
  /** Of how many tries of a step this is the cost. */
  tries: Schema.Finite,
  /** Of how many of them a part is not known, or all of it. The amounts are without what is not known. */
  unpriced: Schema.Struct({ billed: Schema.Finite, listPrice: Schema.Finite, machine: Schema.Finite }),
}).annotate({ identifier: "Cost" });

/** What some runs cost, by what came of them. */
export const CostsSchema = Schema.Struct({
  /** How many of them there are. One that is `replaced` was good, and the run that asked for it had its work done again. */
  runs: Schema.Struct({ good: Schema.Finite, replaced: Schema.Finite, scrap: Schema.Finite, stopped: Schema.Finite, open: Schema.Finite }),
  /** Good runs: what still counts of their work. */
  making: CostSchema,
  /** Good runs: what failed, was cut off or was sent back. */
  rework: CostSchema,
  /** Runs that failed, were rejected, ran out of time or were called bad afterwards. */
  scrap: CostSchema,
  /** Runs that somebody cancelled or terminated. */
  stopped: CostSchema,
  /** These four together. */
  total: CostSchema,
  /** Runs that have not ended, which are in none of the above. */
  open: CostSchema,
});
export type Costs = typeof CostsSchema.Type;

/** The same, with what they made and what one of those cost. */
export const EconomicsSchema = Schema.Struct({
  ...CostsSchema.fields,
  /** Null when the factory does not say what one good run makes. */
  units: Schema.NullOr(
    Schema.Struct({
      /** All of the below. */
      made: Schema.Finite,
      approvedByPerson: Schema.Finite,
      approvedByRule: Schema.Finite,
      /** The run passed, and nobody has said yet whether what it made is any good. */
      notJudgedYet: Schema.Finite,
      /** The run passed, and nothing in its workflow asks whether what it made is any good. */
      noReview: Schema.Finite,
    }),
  ),
  /** Each of the costs above, divided by all that was made. Null when that is nothing. */
  perUnit: Schema.NullOr(Schema.Struct({ making: MoneySchema, rework: MoneySchema, scrap: MoneySchema, stopped: MoneySchema, total: MoneySchema })),
});
export type Economics = typeof EconomicsSchema.Type;
