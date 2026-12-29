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
  billed: AmountSchema.annotate({ description: "What was paid, as the ledger has it." }),
  listPrice: AmountSchema.annotate({
    description: "What the same work comes to at the providers' own prices, whoever paid. What was paid is a part of it, so never add the two.",
  }),
  machine: AmountSchema.annotate({ description: "The time of your own machines, which has no rate yet." }),
}).annotate({ identifier: "Money" });
export type Money = typeof MoneySchema.Type;

const CostSchema = Schema.Struct({
  ...MoneySchema.fields,
  tries: Schema.Finite.annotate({ description: "Of how many tries of a step this is the cost." }),
  unpriced: Schema.Struct({ billed: Schema.Finite, listPrice: Schema.Finite, machine: Schema.Finite }).annotate({
    description: "For how many of those tries the amount leaves something out, because nobody knows it.",
  }),
}).annotate({ identifier: "Cost" });

/** What some runs cost, by what came of them. Each line says what it is beside the shape that they share. */
export const CostsSchema = Schema.Struct({
  runs: Schema.Struct({ good: Schema.Finite, replaced: Schema.Finite, scrap: Schema.Finite, stopped: Schema.Finite, open: Schema.Finite }).annotate({
    description: "How many runs there are of each kind. One that is `replaced` was good, and the run that asked for it had its work done again.",
  }),
  making: CostSchema.annotateKey({ description: "The work that counts in good runs: those that passed, and that nobody has called bad since." }),
  rework: CostSchema.annotateKey({
    description: "What was done again in good runs: tries of a step that failed, were cut off or were sent back. What a step does over inside itself counts as making.",
  }),
  scrap: CostSchema.annotateKey({ description: "Runs that failed, were rejected, ran out of time or were called bad afterwards." }),
  stopped: CostSchema.annotateKey({ description: "Runs that somebody cancelled or terminated." }),
  total: CostSchema.annotateKey({ description: "These four together." }),
  open: CostSchema.annotateKey({ description: "Runs that have not ended. They are not in the total." }),
});
export type Costs = typeof CostsSchema.Type;

/** The same, with what they made and what one of those cost. */
export const EconomicsSchema = Schema.Struct({
  ...CostsSchema.fields,
  units: Schema.NullOr(
    Schema.Struct({
      made: Schema.Finite.annotate({ description: "All of the others together." }),
      approvedByPerson: Schema.Finite,
      approvedByRule: Schema.Finite,
      notJudgedYet: Schema.Finite.annotate({ description: "The run passed, and nobody has said yet whether what it made is any good." }),
      noReview: Schema.Finite.annotate({ description: "The run passed, and nothing in its workflow asks whether what it made is any good." }),
    }),
  ).annotate({ description: "What the good runs made, by who approved it. Null when the factory does not say what one good run makes." }),
  perUnit: Schema.NullOr(Schema.Struct({ making: MoneySchema, rework: MoneySchema, scrap: MoneySchema, stopped: MoneySchema, total: MoneySchema })).annotate({
    description: "What one of those cost: each line divided by all that was made. Null when that is nothing.",
  }),
});
export type Economics = typeof EconomicsSchema.Type;

/** Money is counted in whole millicents, and a budget is told in dollars. */
export const MILLICENTS_PER_USD = 100_000;

/** Whole millicents as dollars. Exact to a thousandth of a cent. */
export const usdOf = (millicents: number): number => millicents / MILLICENTS_PER_USD;

/** Dollars as whole millicents. What is finer than a thousandth of a cent is rounded off. */
export const millicentsOf = (usd: number): number => Math.round(usd * MILLICENTS_PER_USD);

/** No budget is larger than this, so that whatever is counted against one stays a whole number that is exact. */
export const MAX_BUDGET_USD = 1_000_000_000;
/** No workspace is let more runs at once than this. */
export const MAX_CONCURRENT_RUNS = 10_000;

const UsdCap = (description: string) =>
  Schema.optional(
    Schema.NullOr(Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: MAX_BUDGET_USD }, { message: `Expected dollars from 0 to ${MAX_BUDGET_USD}` })))),
  ).annotate({ description });

const PER_RUN = "The most that one run may cost, in dollars, together with the runs that it started in the same workspace.";
const MONTHLY = "The most that all runs of the workspace may cost in one calendar month of UTC, in dollars.";
const AT_ONCE = "How many runs of the workspace may be running at once.";

/** The limits of a budget as they are given. `absent` says what becomes of one that is null or left out. */
const limitsGiven = (absent: string) =>
  Schema.Struct({
    perRunUsdCap: UsdCap(`${PER_RUN} A step is told what is left of it and may spend no more, none begins once it is spent, and the run then fails with \`workspace_budget_exceeded\`. ${absent}`),
    monthlyUsdCap: UsdCap(
      `${MONTHLY} Once it is spent, no run is started for the workspace, none of its queued runs is claimed, and a run under way fails with \`workspace_budget_exceeded\` when it would spend more. 0 lets nothing start. ${absent}`,
    ),
    maxConcurrentRuns: Schema.optional(
      Schema.NullOr(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: MAX_CONCURRENT_RUNS }, { message: `Expected a whole number from 1 to ${MAX_CONCURRENT_RUNS}` })))),
    ).annotate({ description: `${AT_ONCE} The others wait in their queues. ${absent}` }),
  });

/** The budget that a workspace is given. It takes the place of the one before, so a limit that is left out or null is taken off. */
export const WorkspaceBudgetInputSchema = limitsGiven("Null or absent for none.");
export type WorkspaceBudgetInput = typeof WorkspaceBudgetInputSchema.Type;

/** What is changed of the budget that a workspace has. A limit that is left out stays, and null takes one off. */
export const WorkspaceBudgetChangeSchema = limitsGiven("Null takes it off, and absent keeps it as it is.");

/** The budget of a workspace, as it is kept. */
export const WorkspaceBudgetSchema = Schema.Struct({
  workspaceId: Schema.String,
  perRunUsdCap: Schema.NullOr(Schema.Finite).annotate({ description: `${PER_RUN} Null for no cap.` }),
  monthlyUsdCap: Schema.NullOr(Schema.Finite).annotate({ description: `${MONTHLY} Null for no cap.` }),
  maxConcurrentRuns: Schema.NullOr(Schema.Int).annotate({ description: `${AT_ONCE} Null for no limit.` }),
  createdAt: Schema.String.annotate({ description: "When the workspace was first given a budget that it still has." }),
  updatedAt: Schema.String.annotate({ description: "When it was last given or changed." }),
}).annotate({ identifier: "WorkspaceBudget" });
export type WorkspaceBudget = typeof WorkspaceBudgetSchema.Type;

/** What a workspace has spent in the month that is under way, and what its budget leaves. */
export const WorkspaceUsageSchema = Schema.Struct({
  workspaceId: Schema.String,
  period: Schema.Struct({ start: Schema.String, end: Schema.String }).annotate({
    description: "The calendar month of UTC that is counted: from its first instant until the first instant of the next, which is left out.",
  }),
  spentUsd: Schema.Finite.annotate({ description: "What was paid for the runs of the workspace within the period, whenever each run started. A run counts once, also when another run of the workspace started it." }),
  budget: Schema.NullOr(WorkspaceBudgetSchema).annotate({ description: "Null when the workspace has no budget, and so no limit." }),
  remainingUsd: Schema.NullOr(Schema.Finite).annotate({ description: "What is left of the monthly cap, never less than 0. Null when there is no monthly cap." }),
  exhausted: Schema.Boolean.annotate({ description: "Whether the monthly cap is spent, so that nothing more is started for the workspace." }),
  activeRuns: Schema.Finite.annotate({ description: "The runs of the workspace that have not ended: queued, running, asleep or waiting for a person." }),
  runningRuns: Schema.Finite.annotate({ description: "Those of them that a worker is carrying out now, which `maxConcurrentRuns` counts." }),
  byFactory: Schema.Array(
    Schema.Struct({
      factoryId: Schema.String,
      spentUsd: Schema.Finite.annotate({ description: "What was paid for its runs within the period." }),
      runs: Schema.Finite.annotate({ description: "How many of its runs were paid for within the period." }),
      activeRuns: Schema.Finite.annotate({ description: "How many of its runs have not ended." }),
    }),
  ).annotate({ description: "The same for each factory that has runs of the workspace which were paid for in the period or have not ended, the one that cost the most first." }),
}).annotate({ identifier: "WorkspaceUsage" });
export type WorkspaceUsage = typeof WorkspaceUsageSchema.Type;
