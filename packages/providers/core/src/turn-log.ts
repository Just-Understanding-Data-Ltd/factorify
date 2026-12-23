import type { TokenUsage, TurnResult } from "./contract";
import type { NormalizedStreamEvent, TurnOutput } from "./stream-line";
import type { ConversationTotal, TokensByKind } from "./usage";

/** What a turn has said so far. Every provider hands its output through one of these. */
export interface TurnLog {
  readonly add: (output: TurnOutput) => void;
  /** The answer: the agent's final message, or everything it streamed when it marked none as final. */
  readonly answer: () => string;
  readonly error: () => { readonly message: string; readonly rateLimited: boolean; readonly turnFailed: boolean };
  /** What a result or a failure carries besides its text. */
  readonly facts: () => Omit<TurnResult, "text">;
  /** What the agent began and never said the end of, each as it was last told of. */
  readonly unfinished: () => ReadonlyArray<NormalizedStreamEvent>;
}

export const makeTurnLog = (onOutput: (output: TurnOutput) => void): TurnLog => {
  let streamed = "";
  let final = "";
  let message = "";
  let rateLimited = false;
  let turnFailed = false;
  let nativeSessionId: string | undefined;
  let costMillicents: number | undefined;
  let usage: TokenUsage | undefined;
  let tokens: TokensByKind | undefined;
  let model: string | undefined;
  let conversationTotal: ConversationTotal | undefined;
  const open = new Map<string, NormalizedStreamEvent>();
  return {
    add: (output) => {
      nativeSessionId ??= output.nativeSessionId;
      if (output.assistantDelta) streamed += output.assistantDelta;
      if (output.finalAssistantText) {
        final = output.finalAssistantText;
        // It got over whatever went wrong before.
        message = "";
        rateLimited = false;
        turnFailed = false;
      }
      if (output.errorMessage) message = output.errorMessage;
      if (output.rateLimited) rateLimited = true;
      if (output.turnFailed) turnFailed = true;
      costMillicents = output.costMillicents ?? costMillicents;
      if (output.addedCostMillicents !== undefined) costMillicents = (costMillicents ?? 0) + output.addedCostMillicents;
      tokens = output.tokens ?? tokens;
      model = output.model ?? model;
      conversationTotal = output.conversationTotal ?? conversationTotal;
      for (const event of output.events) {
        const { usedTokens, maxTokens, cachedTokens, reasoningTokens } = event;
        if (usedTokens !== undefined) usage = { usedTokens, maxTokens, cachedTokens, reasoningTokens };
        if (event.status === "inProgress") open.set(event.itemId, event);
        else open.delete(event.itemId);
      }
      onOutput(output);
    },
    answer: () => (final || streamed).trim(),
    error: () => ({ message, rateLimited, turnFailed }),
    facts: () => ({ nativeSessionId, costMillicents, usage, tokens, model, conversationTotal }),
    unfinished: () => [...open.values()],
  };
};

/** Splits output that arrives in pieces into whole lines. `end` hands on a last line without a newline. */
export const lineReader = (onLine: (line: string) => void): { readonly push: (text: string) => void; readonly end: () => void } => {
  let rest = "";
  return {
    push: (text) => {
      const lines = (rest + text).split(/\r?\n/);
      rest = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    },
    end: () => {
      if (rest.trim()) onLine(rest);
      rest = "";
    },
  };
};
