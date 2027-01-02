/** Leaf failure, token-usage and model-name primitives shared across provider-core modules (browser-safe). */
import { Data } from "effect";

export interface TokenUsage {
  readonly usedTokens: number;
  readonly maxTokens?: number | undefined;
  readonly cachedTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
}

export type TurnFailureReason =
  | "rate_limited"
  | "signed_out"
  /** The model or its service would not do what was asked. */
  | "refused"
  /** The model does not take a setting the turn asked for, or this version of the agent takes no tools. The message says what would do. */
  | "unsupported"
  /** The program ended early, or could not be started. */
  | "crashed"
  /** The agent says its turn failed, or gave no answer. */
  | "failed"
  | "timed_out"
  | "interrupted";

export class TurnFailure extends Data.TaggedError("TurnFailure")<{
  readonly reason: TurnFailureReason;
  /** The same turn may work later, with nothing changed. */
  readonly retryable: boolean;
  readonly message: string;
  /** What the agent had said, when it said anything. */
  readonly said?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly nativeSessionId?: string | undefined;
  readonly costMillicents?: number | undefined;
}> {}

/** The model argument without its provider prefix, or undefined to let the agent choose. */
export const chosenModel = (model: string, prefix: RegExp, alsoDefault?: string): string | undefined => {
  const name = model.replace(prefix, "").trim();
  return name === "" || /^(?:auto|default)$/i.test(name) || name === alsoDefault ? undefined : name;
};
