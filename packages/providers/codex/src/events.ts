/** What Codex tells of a turn while it runs, as the output every provider hands on. */
import {
  callEvent,
  failureLine,
  type LineEvents,
  messageEvent,
  reasonOf,
  thoughtEvent,
  type TokensByKind,
  toldText,
  type TurnFailure,
  turnFailure,
  type TurnFailureReason,
  usageEvents,
} from "@factorify/provider-core";
import { Option, Schema } from "effect";
import type { CodexErrorInfo } from "./generated/v2/CodexErrorInfo";
import { decodeNotice, type Item, type Notice, type TokenCounts, type TurnErrorRead } from "./protocol";

/** The errors Codex has a name for that every agent has. */
const REASONS: Partial<Readonly<Record<Extract<CodexErrorInfo, string>, TurnFailureReason>>> = {
  usageLimitExceeded: "rate_limited",
  rateLimitExceeded: "rate_limited",
  serverOverloaded: "rate_limited",
  apiKeySpendLimitExceeded: "rate_limited",
  projectSpendLimitExceeded: "rate_limited",
  organizationSpendLimitExceeded: "rate_limited",
  gatewaySpendLimitExceeded: "rate_limited",
  unauthorized: "signed_out",
  cyberPolicy: "refused",
  bioPolicy: "refused",
  misalignmentPolicyViolation: "refused",
};
const NAMED: ReadonlyMap<string, TurnFailureReason> = new Map(Object.entries(REASONS));
const BY_STATUS: ReadonlyMap<number, TurnFailureReason> = new Map([
  [401, "signed_out"],
  [429, "rate_limited"],
]);
const decodeStatus = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Struct({ httpStatusCode: Schema.Number })));

const reasonFor = ({ codexErrorInfo }: TurnErrorRead): TurnFailureReason | undefined => {
  if (typeof codexErrorInfo === "string") return NAMED.get(codexErrorInfo);
  const [failed] = Object.values(Option.getOrElse(decodeStatus(codexErrorInfo), () => ({})));
  return failed && BY_STATUS.get(failed.httpStatusCode);
};

const textOf = ({ message, additionalDetails }: TurnErrorRead): string =>
  `${message || "Agent turn failed"}${additionalDetails ? ` (${additionalDetails})` : ""}`;

/** Why a turn failed. Codex's own name for the error goes before what its message sounds like. */
export const failureFrom = (error: TurnErrorRead): TurnFailure => {
  const message = textOf(error);
  return turnFailure(reasonFor(error) ?? reasonOf(message) ?? "failed", message);
};

const readItem = (item: Item, itemId: (id: string) => string, turnId: string, status: "inProgress" | "completed"): LineEvents | undefined => {
  if (!("type" in item)) return undefined;
  if (item.type === "agentMessage") {
    // One that has only begun has no text yet: that comes in pieces, and then once more as a whole.
    return item.text === ""
      ? undefined
      : { finalAssistantText: item.text, events: [messageEvent(turnId, item.text, { done: status === "completed", itemId: itemId(item.id) })] };
  }
  if (item.type === "reasoning") {
    const thought = item.summary.join("\n");
    return thought === "" ? undefined : { events: [thoughtEvent(itemId(item.id), thought, { done: status === "completed" })] };
  }
  const ended = item.status === "failed" || item.status === "declined" ? "failed" : status;
  if (item.type === "mcpToolCall") {
    const { tool = "Tool", arguments: input } = item;
    const call = { itemId: itemId(item.id), itemType: "mcp_tool_call" as const, title: tool, tool, input };
    return { events: [callEvent(call, ended, item.error?.message ?? toldText(item.result?.content))] };
  }
  const { command = "command", exitCode, aggregatedOutput } = item;
  const call = { itemId: itemId(item.id), itemType: "command_execution" as const, title: command, command, exitCode: exitCode ?? undefined };
  return { events: [callEvent(call, ended, aggregatedOutput ?? "")] };
};

/** How a turn ended: `completed`, or another of Codex's words for it, with the error if there was one. */
export interface TurnEnd {
  readonly status: string;
  readonly error: TurnErrorRead | undefined;
}

const countEach = (of: (name: keyof TokenCounts) => number): TokenCounts => ({
  inputTokens: of("inputTokens"),
  cachedInputTokens: of("cachedInputTokens"),
  cacheWriteInputTokens: of("cacheWriteInputTokens"),
  outputTokens: of("outputTokens"),
});
/** Codex counts what its cache gave and was given among the input tokens. */
const kindsOf = ({ inputTokens, cachedInputTokens: cacheRead, cacheWriteInputTokens: cacheWrite, outputTokens: output }: TokenCounts): TokensByKind =>
  ({ input: Math.max(0, inputTokens - cacheRead - cacheWrite), cacheRead, cacheWrite, output });

/**
 * Reads the notices of one turn. Those that arrive before `begin` says which turn it is are kept until
 * then, and those of any other turn or conversation are left out: an opened one tells of its past.
 */
export const makeTurnReader = (
  turnId: string,
  { onOutput, onEnd }: { readonly onOutput: (output: LineEvents) => void; readonly onEnd: (end: TurnEnd) => void },
) => {
  const itemId = (id: string) => `${turnId}_${id}`;
  let turn: { readonly threadId: string; readonly codexTurnId: string } | undefined;
  const early: Array<Notice> = [];
  let errors = 0;
  let lastError = "";
  /** What the conversation had come to when it was last counted. */
  let counted: TokenCounts | undefined;
  let used = countEach(() => 0);

  const fail = (error: TurnErrorRead) => {
    const message = textOf(error);
    // The error that ends a turn is told twice.
    if (message === lastError) return;
    lastError = message;
    errors += 1;
    onOutput(failureLine(turnId, errors, message));
  };

  /**
   * The counts are of the whole conversation, and start over when it is compacted. What it had used before this turn is
   * what Codex told of the turn before, or else all but the first answer.
   */
  const count = ({ total, last }: { readonly total: TokenCounts; readonly last: TokenCounts }) => {
    const before = counted ?? countEach((name) => total[name] - last[name]);
    used = countEach((name) => used[name] + Math.max(0, total[name] - before[name]));
    counted = total;
    onOutput({ events: [], tokens: kindsOf(used) });
  };

  const read = (told: Notice) => {
    if (turn === undefined) return void early.push(told);
    const { method, params } = told;
    const about = method === "turn/completed" ? params.turn.id : params.turnId;
    if (params.threadId !== turn.threadId) return;
    if (about !== turn.codexTurnId) {
      if (method === "thread/tokenUsage/updated") counted ??= params.tokenUsage.total;
      return;
    }
    if (method === "item/agentMessage/delta") {
      onOutput({ assistantDelta: params.delta, events: [messageEvent(turnId, params.delta, { append: true, itemId: itemId(params.itemId) })] });
    } else if (method === "item/reasoning/summaryTextDelta") {
      onOutput({ events: [thoughtEvent(itemId(params.itemId), params.delta, { append: true })] });
    } else if (method === "item/started" || method === "item/completed") {
      const output = readItem(params.item, itemId, turnId, method === "item/completed" ? "completed" : "inProgress");
      if (output) onOutput(output);
    } else if (method === "thread/tokenUsage/updated") count(params.tokenUsage);
    else if (method === "error") fail(params.error);
    else {
      const { status = "", error } = params.turn;
      if (error) fail(error);
      onOutput({ events: usageEvents(turnId, { usedTokens: used.inputTokens + used.outputTokens, cachedTokens: used.cachedInputTokens }) });
      onEnd({ status, error: error ?? undefined });
    }
  };

  return {
    receive: (method: string, params: Schema.Json | undefined): void => {
      const told = Option.getOrUndefined(decodeNotice({ method, params }));
      if (told) read(told);
      // Nothing else says that a turn is over, so this one must not go missing.
      else if (method === "turn/completed" && turn !== undefined) onEnd({ status: "unreadable", error: undefined });
    },
    begin: (threadId: string, codexTurnId: string): void => {
      turn = { threadId, codexTurnId };
      for (const told of early.splice(0)) read(told);
    },
  };
};
export type TurnReader = ReturnType<typeof makeTurnReader>;
