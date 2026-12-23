/** What a vertical says about its factories, rubrics and arms, and what a factory may opt in to: a reward made of metrics, and agents whose instructions may be improved. */
import { Schema } from "effect";
import { MEDIA_TYPE } from "./file-types";
import { type ReviewSettings, WorkflowRefSchema } from "./protocol";
import { AgentSchema } from "./settings";

const Share = Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0)));

/** The metric that is the run's own score, 0 to 100: recording it scores the run, whether or not a step did. */
export const SCORE_METRIC = "score";

/** How one metric counts: a part of `fullMarkAt`, or everything from `hitAt` on and nothing below it. */
const RewardTermSchema = Schema.Struct({
  /** The `metricKey` it is recorded under. */
  metric: Schema.NonEmptyString,
  weight: Share,
  /** The value that earns everything; half of it earns half. 1 by default, 100 for a metric in percent. */
  fullMarkAt: Schema.optionalKey(Share),
  /** Everything from this value on, and nothing below it. Used instead of `fullMarkAt`. */
  hitAt: Schema.optionalKey(Schema.Finite),
  /** Only measurements taken this many hours after the run, so that young and old runs compare. */
  afterHours: Schema.optionalKey(Schema.Struct({ from: Schema.Finite, to: Schema.Finite })),
}).pipe(
  Schema.check(
    Schema.makeFilter(({ metric, hitAt, fullMarkAt, afterHours }) => {
      if (metric === SCORE_METRIC) return "The run's own score counts by scoreWeight, not as a metric";
      if (hitAt !== undefined && fullMarkAt !== undefined) return `"${metric}" has both hitAt and fullMarkAt; give one`;
      if (afterHours && afterHours.from > afterHours.to) return `"${metric}" counts afterHours from ${afterHours.from} to ${afterHours.to}, which is never`;
      return undefined;
    }),
  ),
);
export type RewardTerm = typeof RewardTermSchema.Type;

/**
 * What a run that passed earns its arm, from 0 to 1: the weighted mean of its score and of the metrics it
 * has so far. A metric that has not come in yet is left out, and the reward is put right when it does.
 */
export const RewardFormulaSchema = Schema.Struct({
  /** How much the run's own score counts. 0 leaves it out. */
  scoreWeight: Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  metrics: Schema.Array(RewardTermSchema),
}).pipe(
  Schema.check(
    Schema.makeFilter(({ scoreWeight, metrics }) => (scoreWeight === 0 && metrics.length === 0 ? "Nothing counts: give scoreWeight or a metric a weight" : undefined)),
  ),
);
export type RewardFormula = typeof RewardFormulaSchema.Type;

export const DEFAULT_LEARN_FROM = { minRuns: 20, worst: 0.25, best: 0.25 } as const;

/** Learn from measured reward outcomes instead of judge scores and human verdicts. */
export const LearnFromSchema = Schema.Struct({
  by: Schema.Literal("reward"),
  /** Minimum fully measured runs of the parent arm required before proposing. Default 20. */
  minRuns: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(4)))),
  /** Share of the ranked cohort taken as worst runs (traces). Default 0.25. */
  worst: Schema.optionalKey(Share),
  /** Share of the ranked cohort taken as best runs (good examples). Default 0.25. */
  best: Schema.optionalKey(Share),
}).pipe(
  Schema.check(
    Schema.makeFilter(({ worst = DEFAULT_LEARN_FROM.worst, best = DEFAULT_LEARN_FROM.best }) => {
      if (worst + best > 1) return `learnFrom worst (${worst}) + best (${best}) must be at most 1`;
      return undefined;
    }),
  ),
);
export type LearnFrom = typeof LearnFromSchema.Type;

export interface ResolvedLearnFrom {
  readonly by: "reward";
  readonly minRuns: number;
  readonly worst: number;
  readonly best: number;
}

export const resolveLearnFrom = (learnFrom: LearnFrom): ResolvedLearnFrom => ({
  by: learnFrom.by,
  minRuns: learnFrom.minRuns ?? DEFAULT_LEARN_FROM.minRuns,
  worst: learnFrom.worst ?? DEFAULT_LEARN_FROM.worst,
  best: learnFrom.best ?? DEFAULT_LEARN_FROM.best,
});

export const ImproveSchema = Schema.Struct({
  /** Names of the factory's agents. */
  agents: Schema.Array(Schema.NonEmptyString),
  /** What a proposal must leave as it is, one rule each. The rubric's criteria always count among them. */
  keep: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Optional outcome-based learning mode; omitted keeps judge-score and human-verdict mode. */
  learnFrom: Schema.optionalKey(LearnFromSchema),
});
export type Improve = typeof ImproveSchema.Type;

/** Whether reviews wait for a person or pass by themselves. */
const ApprovalModeSchema = Schema.Literals(["needs_human_approve", "auto_approve"]);
export type ApprovalMode = typeof ApprovalModeSchema.Type;

export const ArmStatusSchema = Schema.Literals(["active", "candidate", "retired"]);
export type ArmStatus = typeof ArmStatusSchema.Type;

/** A vertical factory without its review settings, reward and improve, which are checked on their own. */
export const VerticalFactoryCoreSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  /** What it makes, as a media type. */
  outputType: Schema.String.pipe(Schema.check(Schema.isPattern(MEDIA_TYPE, { expected: "a media type such as text/markdown or video/mp4" }))),
  /** The typed workflow its runs carry out. */
  workflow: WorkflowRefSchema,
  /** The workflow's named agents, which arms may set differently. */
  agents: Schema.optional(Schema.Array(AgentSchema)),
  defaultRubricId: Schema.String,
  approvalMode: ApprovalModeSchema,
  autoApproveMinScore: Schema.optional(Schema.Finite),
});

export type VerticalFactorySpec = typeof VerticalFactoryCoreSchema.Type & {
  readonly review?: Partial<ReviewSettings>;
  /** Opt-in: what a run earns its arm, from its score and from metrics. */
  readonly reward?: RewardFormula;
  readonly improve?: Improve;
};

export const VerticalRubricSpecSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  passThreshold: Schema.Finite,
  criteriaJson: Schema.String,
});
type VerticalRubricSpec = typeof VerticalRubricSpecSchema.Type;

export const VerticalArmSpecSchema = Schema.Struct({
  id: Schema.String,
  factoryId: Schema.String,
  slug: Schema.String,
  status: ArmStatusSchema,
  configJson: Schema.String,
});
type VerticalArmSpec = typeof VerticalArmSpecSchema.Type;

/** A vertical as the control plane reads it. `definePlugin` answers with one that also holds the workflows themselves. */
export interface FactorifyVerticalPlugin {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly factories: ReadonlyArray<VerticalFactorySpec>;
  readonly rubrics: ReadonlyArray<VerticalRubricSpec>;
  readonly arms: ReadonlyArray<VerticalArmSpec>;
}
