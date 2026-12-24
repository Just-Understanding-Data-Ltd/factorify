/** What a vertical says about its factories, rubrics and arms, and what a factory may opt in to: a reward made of metrics, and agents whose instructions may be improved. */
import { Duration, Option, Result, Schema } from "effect";
import type { WorkflowSchemas } from "./accepted-value";
import { MEDIA_TYPE } from "./file-types";
import { type ReviewSettings, WorkflowRefSchema } from "./protocol";
import { wrongCriteria } from "./rubric";
import { AgentSchema } from "./settings";

export { resultTypes } from "./output";

/** An id or a key as people read it: `short-article` is "Short article". */
export const inWords = (id: string): string =>
  id
    .replace(/([A-Z])/g, " $1")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/^./, (letter) => letter.toUpperCase());

/** What to say of two factories that have one id. */
export const sharedId = (id: string, first: string, second: string): string =>
  `${second} has the id "${id}", which ${first} has too. They become one factory, with the arms of both and all else from the last one. Give one an id of its own: defineFactory({ id: "${id}-2", ... })`;

/** What an arm says of itself rather than of how its runs are done: Factorify notes it there. */
export const ARM_MARKS = ["role", "configHash", "createdBy"] as const;
/** Words that mean something in every arm, so that no setting can have them: what it changes of the agents, and its marks. */
export const ARM_WORDS = ["provider", "model", "reasoning", "agents", ...ARM_MARKS] as const;

/** A score that others are held against. No work scores less than 0 or more than 100. */
const Mark = Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }, { expected: "a score from 0 to 100" })));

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
      if (afterHours && (afterHours.from > afterHours.to || afterHours.to < 0)) return `"${metric}" counts afterHours from ${afterHours.from} to ${afterHours.to}, which is never`;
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

const DEFAULT_LEARN_FROM = { minRuns: 20, worst: 0.25, best: 0.25 } as const;

/** Learn from what runs earned, in place of what a judge or a person said of them. */
const LearnFromSchema = Schema.Struct({
  by: Schema.Literal("reward"),
  /** How many runs of the arm must have been measured in full. 20 by default. */
  minRuns: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(4)))),
  /** Which part of them, those that earned least, is what went wrong. A quarter by default. */
  worst: Schema.optionalKey(Share),
  /** Which part of them, those that earned most, is what went well. A quarter by default. */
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

export const ImproveSchema = Schema.Struct({
  /** Names of the factory's agents. */
  agents: Schema.Array(Schema.NonEmptyString),
  /** What a proposal must leave as it is, one rule each. The rubric's criteria always count among them. */
  keep: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** What proposals learn from. Without it, from what judges and people said of the runs. */
  learnFrom: Schema.optionalKey(LearnFromSchema),
});
export type Improve = typeof ImproveSchema.Type;

/** How proposals learn from what runs earned, with nothing left out. */
export interface MeasuredLearning extends Required<Omit<LearnFrom, "by">> {
  /** It counts one metric or more. */
  readonly formula: RewardFormula;
}

/** How a factory's proposals learn from its reward: undefined when they do not, or why they cannot. */
export const measuredLearning = ({ learnFrom }: Improve, reward: RewardFormula | undefined): Result.Result<MeasuredLearning | undefined, string> => {
  if (!learnFrom) return Result.succeed(undefined);
  if (!reward || reward.metrics.length === 0) return Result.fail("sets improve.learnFrom, but its reward has no metrics");
  const { minRuns, worst, best } = { ...DEFAULT_LEARN_FROM, ...learnFrom };
  return Result.succeed({ formula: reward, minRuns, worst, best });
};

const MINUTE_MS = 60_000;
const LONGEST_EVERY_MS = 30 * 1440 * MINUTE_MS;
/** How often something happens, with its unit: "30 minutes", "2 hours". A number alone would leave open what it counts. */
const EverySchema = Schema.TemplateLiteral([Schema.Number, " ", Schema.Literals(["minute", "minutes", "hour", "hours", "day", "days"])]).pipe(
  Schema.check(
    Schema.makeFilter((every) => {
      const ms = Option.match(Duration.fromInput(every), { onNone: () => Number.NaN, onSome: Duration.toMillis });
      return ms >= MINUTE_MS && ms <= LONGEST_EVERY_MS ? undefined : `"${every}" must be from "1 minute" to "30 days"`;
    }),
  ),
);
type Every = typeof EverySchema.Type;
export const everyMs = (every: Every): number => Duration.toMillis(every);

/**
 * An agent that looks after a factory: it looks at the new runs, and when something is wrong it stops the factory, mends
 * the code and starts it again.
 */
export const SupervisorSchema = Schema.Struct({
  /** Who looks. Its provider must take tools: Claude Code, Codex, pi, OpenCode, or one that speaks OpenAI's API. */
  agent: AgentSchema,
  /** How often it is started, unless it is at work still: "30 minutes", "2 hours". Without anything new it is not. */
  every: EverySchema,
  /** What it looks at, and what is not to be. It may also say when to look again sooner. */
  prompt: Schema.NonEmptyString,
  /**
   * How far it may go. "fix", the default: it stops the factory, changes its code and starts it again, for which it has a
   * shell on the worker's machine. "stop": it stops the factory, and a person starts it again. "tell": it only tells you.
   */
  may: Schema.optionalKey(Schema.Literals(["fix", "stop", "tell"])),
  /** A command that must succeed before changed code is used, such as "pnpm test". It is run in the folder of the code. */
  test: Schema.optionalKey(Schema.NonEmptyString),
  /** How many changes to the code it may put to use for one problem before it leaves the factory stopped and asks for you. 3 by default. */
  tries: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 20 })))),
});
export type SupervisorSettings = typeof SupervisorSchema.Type;

/** What one good run of a factory makes. Its costs are told for each. */
export const UnitSchema = Schema.Struct({ name: Schema.NonEmptyString });
export type Unit = typeof UnitSchema.Type;

/** Whether reviews wait for a person, pass by themselves when the work is good enough, or never hold a run, whose work a person then judges once it is done. */
export const ApprovalModeSchema = Schema.Literals(["needs_human_approve", "auto_approve", "review_after"]);
export type ApprovalMode = typeof ApprovalModeSchema.Type;

export const ArmStatusSchema = Schema.Literals(["active", "candidate", "retired"]);
export type ArmStatus = typeof ArmStatusSchema.Type;

/** A vertical factory without its schemas, review settings, reward, improve, supervisor and unit, which are checked on their own. */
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
  autoApproveMinScore: Schema.optional(Mark),
});

export type VerticalFactorySpec = typeof VerticalFactoryCoreSchema.Type & {
  /** What its workflow says of runs and arms. Absent from a vertical that was made with an older SDK. */
  readonly schemas?: WorkflowSchemas;
  readonly review?: Partial<ReviewSettings>;
  /** Opt-in: what a run earns its arm, from its score and from metrics. */
  readonly reward?: RewardFormula;
  readonly improve?: Improve;
  /** Opt-in: the agent that looks after it. */
  readonly supervisor?: SupervisorSettings;
  readonly unit?: Unit;
};

export const VerticalRubricSpecSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  passThreshold: Mark,
  criteriaJson: Schema.String.pipe(Schema.check(Schema.makeFilter(wrongCriteria))),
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
