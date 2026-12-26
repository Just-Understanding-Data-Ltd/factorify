/** Who answered the agents' questions of a run, as `factory_runs.answered_by_json` has it. Effect only, so a client can read it. */
import { AgentChoiceSchema, AnswererSchema } from "@factorify/sdk/protocol";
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

/** Who is to answer for an agent of a run, and who answers instead when that one has no room left, in this order. */
export const PlannedAgentSchema = Schema.Struct({ ...AgentChoiceSchema.fields, fallbacks: Schema.optionalKey(Schema.Array(AnswererSchema)) });
export type PlannedAgent = typeof PlannedAgentSchema.Type;

const decodePlanned = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ agents: Schema.Array(PlannedAgentSchema) })));

/** The models that a run was set up with, as its manifest has them. None for a run that has no agents of its own, or is from before this was kept. */
export const plannedAgentsIn = (manifestJson: string): ReadonlyArray<PlannedAgent> => Option.match(decodePlanned(manifestJson), { onNone: () => [], onSome: ({ agents }) => agents });
