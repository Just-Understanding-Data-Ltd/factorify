/** What an arm is, how well it does and where it came from. */
import { Schema } from "effect";
import { ArmStatusSchema } from "@factorify/sdk/factory-settings";

/** What an arm's config says about the arm itself rather than about how its runs are done. */
export const ARM_MARKS: ReadonlySet<string> = new Set(["role", "configHash", "createdBy"]);

export const BanditArmSchema = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  slug: Schema.String,
  status: Schema.String,
  parent_arm_id: Schema.NullOr(Schema.String),
  optimizer: Schema.NullOr(Schema.String),
  config_json: Schema.String,
  trials: Schema.Finite,
  successes: Schema.Finite,
  reward_sum: Schema.Finite,
  total_cost_millicents: Schema.Finite,
  updated_at: Schema.String,
  /** Where a proposed arm came from; null for every other arm. */
  proposal_json: Schema.NullOr(Schema.String),
}).annotate({ identifier: "BanditArm" });

/** What an arm is to its factory. */
export const ArmRoleSchema = Schema.Literals(["explore", "baseline", "gepa", "mipro"]);

/** An arm as the bandit sees it. */
export const TwoLevelArmStateSchema = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  role: ArmRoleSchema,
  version: Schema.Finite,
  status: ArmStatusSchema,
  /** Effective Beta parameters: alpha = 1 + hits, beta = 1 + misses (less what `bandits.decay` took away). */
  alpha: Schema.Finite,
  beta: Schema.Finite,
  windowPosts: Schema.Finite,
});
export type TwoLevelArmState = typeof TwoLevelArmStateSchema.Type;

/** The mean of an arm's results, from 0 to 1, and the 95% interval around it. */
export const BetaCredibleIntervalSchema = Schema.Struct({ mean: Schema.Finite, ciLow: Schema.Finite, ciHigh: Schema.Finite });
export type BetaCredibleInterval = typeof BetaCredibleIntervalSchema.Type;

/** Which arms of a factory to retire, and which are ready for a new version. */
export const ArmsVerdictSchema = Schema.Struct({
  leaderArmId: Schema.NullOr(Schema.String),
  retireArmIds: Schema.Array(Schema.String),
  readyForInnerUpgradeIds: Schema.Array(Schema.String),
  /** By the id of each active arm. */
  intervals: Schema.Record(Schema.String, BetaCredibleIntervalSchema),
}).annotate({ identifier: "ArmsVerdict" });
export type ArmsVerdict = typeof ArmsVerdictSchema.Type;

/** What a proposed arm says about where it came from, for whoever decides on it. */
export const ArmProposalSchema = Schema.Struct({
  runId: Schema.String,
  agent: Schema.String,
  diagnosis: Schema.String,
  /** The instructions the parent arm gives. The new ones are in the arm's own settings. */
  before: Schema.String,
});
export type ArmProposal = typeof ArmProposalSchema.Type;

/** What becomes of a proposal: it is made, `collecting` until its answer is looked at, and decided on by a person unless no arm can be made of it. */
export const PROPOSAL_STATUSES = ["queued", "running", "collecting", "awaiting_decision", "activated", "retired", "refused", "failed", "cancelled"] as const;
export const ProposalStatusSchema = Schema.Literals(PROPOSAL_STATUSES);
export type ProposalStatus = typeof ProposalStatusSchema.Type;

export const ProposalRunSchema = Schema.Struct({
  runId: Schema.String,
  status: ProposalStatusSchema,
  /** The provider instance that proposes. */
  instanceId: Schema.String,
  /** Not finished yet, or its answer has not been looked at. */
  underWay: Schema.Boolean,
});
export type ProposalRun = typeof ProposalRunSchema.Type;
