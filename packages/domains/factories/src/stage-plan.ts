/**
 * How a factory's stages run. A stage's `run` says what does its work: an agent answering a prompt,
 * or a command. A human-review stage needs none: the run waits there for a reviewer. Stages run one
 * at a time in the order they are listed, each given what the earlier ones produced.
 *
 * A factory none of whose stages has a `run` has no plan; the worker produces a placeholder for it.
 */
import { Option, Schema } from "effect";

const AgentRun = Schema.Struct({
  agent: Schema.Struct({
    /** What to ask, with the {{placeholders}} of `fillPrompt`. */
    prompt: Schema.String,
    /** The provider to ask, by id. By default the `provider` of the run's arm, else "claude". */
    provider: Schema.optional(Schema.String),
    /** By default the `model` of the run's arm, else the provider's own default. */
    model: Schema.optional(Schema.String),
  }),
});

const CommandRun = Schema.Struct({
  /** The program and its arguments, run without a shell. It reads the stage's input as JSON on stdin; what it prints is the output. */
  command: Schema.NonEmptyArray(Schema.String),
  /** A file the command writes in its working folder, kept as the stage's artifact. */
  artifact: Schema.optional(Schema.String),
});

const PlannedStageFields = {
  id: Schema.String,
  dependsOn: Schema.optional(Schema.Array(Schema.String)),
  capabilities: Schema.optional(Schema.Array(Schema.String)),
};

/** The most text a stage may hand on. Anything larger belongs in an artifact. */
export const MAX_STAGE_OUTPUT_CHARS = 262_144;

const ReviewStage = Schema.Struct({
  ...PlannedStageFields,
  kind: Schema.Literal("human-review"),
  /** Where a reviewer's "rewind" goes when they name no stage; the stage before this one by default. */
  rewindTo: Schema.optional(Schema.String),
});

export const WorkStageSchema = Schema.Struct({
  ...PlannedStageFields,
  kind: Schema.String,
  /**
   * Whether an eval stage fails when its answer holds no score. By default it does not: a stage has
   * done its work once it ends without an error. A stage with `rework` always needs one to act on.
   */
  requireScore: Schema.optional(Schema.Boolean),
  /**
   * What an eval stage does with work below the pass mark: send the run back to stage `to`, with its
   * answer as the note, up to `times` times (default 2), then fail the run there. Without it a poor
   * verdict stops nothing until the run ends, so a reviewer can still overrule it.
   */
  rework: Schema.optional(
    Schema.Struct({ to: Schema.String, times: Schema.optional(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 20 })))) }),
  ),
  timeoutSec: Schema.optional(Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 86_400 })))),
  run: Schema.Union([AgentRun, CommandRun]),
});

export type ReviewStage = typeof ReviewStage.Type;
export type WorkStage = typeof WorkStageSchema.Type;
export type PlannedStage = ReviewStage | WorkStage;

/** Whether a stage must answer with a score, rather than only end without an error. */
export const needsScore = (stage: WorkStage): boolean => stage.kind === "eval" && (stage.requireScore === true || stage.rework !== undefined);

export const isReviewStage = (stage: PlannedStage): stage is ReviewStage => !("run" in stage);

const decodeStagesText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.JsonObject)));
const decodeReview = Schema.decodeUnknownOption(ReviewStage);
const decodeWork = Schema.decodeUnknownOption(WorkStageSchema);
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ stagePlan: Schema.Array(Schema.JsonObject) })));

export type StagePlan =
  | { readonly kind: "none" }
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "plan"; readonly stages: ReadonlyArray<PlannedStage> };

const planOf = (stages: ReadonlyArray<Schema.JsonObject>): StagePlan => {
  if (!stages.some((stage) => stage["run"] !== undefined)) return { kind: "none" };
  const invalid = (message: string): StagePlan => ({ kind: "invalid", message });
  const planned: Array<PlannedStage> = [];
  const seen = new Set<string>();
  for (const [index, raw] of stages.entries()) {
    const stage: PlannedStage | undefined =
      raw["kind"] === "human-review" ? Option.getOrUndefined(decodeReview(raw)) : Option.getOrUndefined(decodeWork(raw));
    const name = typeof raw["id"] === "string" ? `"${raw["id"]}"` : `number ${index + 1}`;
    if (!stage) return invalid(`Stage ${name} needs an id and a run: { agent: { prompt } } or { command: [program, ...arguments] }`);
    if (seen.has(stage.id)) return invalid(`Stage ${name} is listed twice`);
    for (const earlier of stage.dependsOn ?? []) {
      if (!seen.has(earlier)) return invalid(`Stage ${name} depends on "${earlier}", which is not listed before it`);
    }
    if (isReviewStage(stage) && stage.rewindTo !== undefined && !seen.has(stage.rewindTo)) {
      return invalid(`Stage ${name} rewinds to "${stage.rewindTo}", which is not listed before it`);
    }
    if (!isReviewStage(stage) && stage.requireScore === true && stage.kind !== "eval") {
      return invalid(`Stage ${name} requires a score, which only an eval stage gives`);
    }
    if (!isReviewStage(stage) && stage.rework !== undefined) {
      if (stage.kind !== "eval") return invalid(`Stage ${name} asks for rework, which only an eval stage can`);
      if (!seen.has(stage.rework.to)) return invalid(`Stage ${name} sends rework to "${stage.rework.to}", which is not listed before it`);
    }
    seen.add(stage.id);
    planned.push(stage);
  }
  return { kind: "plan", stages: planned };
};

/** The plan of a factory's stages_json, for checking a factory when it is registered. */
export const factoryStagePlan = (stagesJson: string): StagePlan =>
  Option.match(decodeStagesText(stagesJson), { onNone: () => ({ kind: "none" }), onSome: planOf });

/** The plan a run was created with: its manifest keeps the stages, so editing a factory never changes a run under way. */
export const runStagePlan = (manifestJson: string): StagePlan =>
  Option.match(decodeManifest(manifestJson), { onNone: () => ({ kind: "none" }), onSome: ({ stagePlan }) => planOf(stagePlan) });

/** What one finished stage left behind for the stages after it. */
export const StageResultSchema = Schema.Struct({
  stageId: Schema.String,
  output: Schema.String.pipe(Schema.check(Schema.isMaxLength(MAX_STAGE_OUTPUT_CHARS))),
  artifact: Schema.optional(
    Schema.Struct({ uri: Schema.String, sha256: Schema.String, mimeType: Schema.String, bytes: Schema.Number }),
  ),
  /** An eval stage's verdict on the run so far, 0 to 100. */
  score: Schema.optional(Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 })))),
  blockers: Schema.optional(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
});
export type StageResult = typeof StageResultSchema.Type;

/** What a stage is given: a prompt's placeholders name its fields, and a command reads it whole as JSON on stdin. */
export const StageInputSchema = Schema.Struct({
  runId: Schema.String,
  title: Schema.String,
  /** The run's own payload. */
  input: Schema.Record(Schema.String, Schema.Json),
  /** The settings of the run's arm. */
  arm: Schema.Record(Schema.String, Schema.Json),
  /** What the stages before it left behind. */
  results: Schema.Array(StageResultSchema),
  /** The criteria of the factory's rubric, as JSON. */
  rubric: Schema.optionalKey(Schema.String),
  /** What the reviewer, or the check, that sent the run back asked for. */
  review: Schema.optionalKey(Schema.String),
  /** What this stage produced before the run was sent back. */
  previous: Schema.optionalKey(Schema.String),
});
export type StageInput = typeof StageInputSchema.Type;

const textOf = (value: Schema.Json): string => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * Fill a prompt's {{placeholders}}: {{title}}, {{input.<name>}}, {{arm.<name>}}, {{stages.<id>}},
 * {{rubric}}, {{review}} and {{previous}}. A name that stands for nothing is an error rather than a
 * blank, so a typo cannot send an agent half a question. After a review sends the run back, a prompt
 * that places neither the note nor the previous version gets both at its end.
 */
export const fillPrompt = (
  prompt: string,
  { title, input, arm, results, rubric, review, previous }: StageInput,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string } => {
  const known = new Map<string, string | undefined>([
    ["title", title],
    ["rubric", rubric ?? ""],
    ["review", review ?? ""],
    ["previous", previous ?? ""],
    ...Object.entries(input).map(([name, value]) => [`input.${name}`, textOf(value)] as const),
    ...Object.entries(arm).map(([name, value]) => [`arm.${name}`, textOf(value)] as const),
    ...results.map((result) => [`stages.${result.stageId}`, result.output] as const),
  ]);
  const unknown = new Set<string>();
  const used = new Set<string>();
  const text = prompt.replaceAll(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, name: string) => {
    const value = known.get(name);
    used.add(name);
    if (value === undefined) unknown.add(name);
    return value ?? "";
  });
  if (unknown.size > 0) {
    return { ok: false, message: `The prompt names ${[...unknown].map((name) => `{{${name}}}`).join(", ")}, which this run does not have` };
  }
  if (review === undefined || used.has("review") || used.has("previous")) return { ok: true, text };
  return {
    ok: true,
    text: [text, ...(previous ? [`Your previous version:\n${previous}`] : []), `A reviewer sent it back:\n${review}`].join("\n\n"),
  };
};

const Verdict = Schema.Struct({
  score: Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  blockers: Schema.optional(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
});
const decodeVerdict = Schema.decodeUnknownOption(Schema.fromJsonString(Verdict));

/** An eval stage's verdict: a JSON object with a score, alone or inside the text around it. */
export const readVerdict = (output: string): typeof Verdict.Type | undefined => {
  const from = output.indexOf("{");
  const to = output.lastIndexOf("}");
  return from < 0 || to < from ? undefined : Option.getOrUndefined(decodeVerdict(output.slice(from, to + 1)));
};
