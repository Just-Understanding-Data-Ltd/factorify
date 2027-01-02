/** Leaf agent interface and effect/ai error mapping shared by annotations, make-step, agent and agent-model. */
import type { TurnTool } from "@factorify/provider-core";
import { type Effect, Option, Predicate, Schema } from "effect";
import type { AiError } from "effect/ai";
import { StepError } from "./journal";
import type { StepContext } from "./runtime";
import type { NamedAgent } from "./settings";
import type { Tool } from "./tool";

/** Tools bound to an Agent, from an `effect/ai` Toolkit + handlers. Pure names for listings, lent on each turn. */
export interface BoundAgentTools {
  readonly names: ReadonlyArray<string>;
  readonly lend: Effect.Effect<ReadonlyArray<TurnTool>, StepError, StepContext>;
}

/** An agent with a name, which any step can ask and an arm can set differently. */
export interface Agent<Name extends string = string> extends NamedAgent<Name> {
  /** @deprecated Use `toolkit` + `handlers` from `effect/ai` instead. */
  readonly tools?: ReadonlyArray<Tool>;
  /** Functions from `effect/ai` that it may call, whatever an arm sets. */
  readonly boundTools?: BoundAgentTools;
}

/** Metadata key where an effect/ai error keeps the step's own failure and thread. */
export const OURS = "factorify";
export const KeptError = Schema.Struct({ [OURS]: Schema.Struct(StepError.fields) });
const keptErrorIn = Schema.decodeUnknownOption(KeptError);

/** What the step fails with: what the agent failed with when it came from Factorify, or a mapped failure from any other `LanguageModel`. */
export const stepErrorOf = (error: AiError.AiError): StepError => {
  const kept = Predicate.hasProperty(error.reason, "metadata") ? keptErrorIn(error.reason.metadata) : Option.none();
  if (Option.isSome(kept)) return new StepError(kept.value[OURS]);
  if (error.reason._tag === "StructuredOutputError") {
    return new StepError({ signature: "answer_does_not_fit", message: `The agent's answer does not fit its schema: ${error.message}`, retryable: true });
  }
  return new StepError({ signature: "language_model_failed", message: error.message, retryable: error.isRetryable });
};
