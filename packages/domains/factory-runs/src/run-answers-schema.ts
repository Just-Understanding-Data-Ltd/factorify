/** Who answered the agents' questions of a run, as `factory_runs.answered_by_json` has it. Effect only, so a client can read it. */
import { AnswererSchema } from "@factorify/sdk/protocol";
import { Option, Schema } from "effect";

/** The questions of one agent that were meant for the same model and that the same model answered. */
export const RunAnswerSchema = Schema.Struct({
  /** The agent's name in the workflow. Absent when the question was for one without a name. */
  agent: Schema.optionalKey(Schema.String),
  /** Who was meant to answer. */
  requested: AnswererSchema,
  /** Who did. */
  used: AnswererSchema,
  /** Whether that one is a fallback, which stood in for the other. */
  fellBack: Schema.Boolean,
  /** The signature of what the one that was meant to answer failed with. Only with a fallback. */
  because: Schema.optionalKey(Schema.String),
  /** How many questions. */
  questions: Schema.Int,
});
export type RunAnswer = typeof RunAnswerSchema.Type;

const RunAnswersJson = Schema.fromJsonString(Schema.Array(RunAnswerSchema));
const decode = Schema.decodeUnknownOption(RunAnswersJson);
export const encodeRunAnswers = Schema.encodeSync(RunAnswersJson);

/** What a run's `answered_by_json` says. Nothing for a run that asked no agent, or is from before this was kept. */
export const runAnswers = (json: string | null | undefined): ReadonlyArray<RunAnswer> => Option.getOrElse(decode(json), () => []);
