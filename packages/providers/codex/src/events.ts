/** What Codex tells of a turn while it runs, as the output every provider hands on. */
import { type LineEvents, failureLine, messageEvent, reasonOf, type TurnFailure, turnFailure, type TurnFailureReason, usageEvents } from "@tx-agent-kit/provider-core";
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
    return thought === ""
      ? undefined
      : { events: [{ itemId: itemId(item.id), itemType: "reasoning", status, title: thought.slice(0, 80).replace(/\s+/g, " "), detailText: thought }] };
  }
  if (item.type === "mcpToolCall") {
    return {
      events: [
        {
          itemId: itemId(item.id),
          itemType: "mcp_tool_call",
          status: item.status === "failed" ? "failed" : status,
          title: item.tool || "Tool",
          detailText: JSON.stringify(item.arguments ?? {}, null, 2),
        },
      ],
    };
  }
  return {
    events: [
      {
        itemId: itemId(item.id),
        itemType: "command_execution",
        status,
        title: item.command || "command",
        detailText: item.aggregatedOutput ?? "",
        payloadJson: JSON.stringify({ command: item.command ?? "", exitCode: item.exitCode ?? 0 }),
      },
    ],
  };
};

/** How a turn ended: `completed`, or another of Codex's words for it, with the error if there was one. */
export interface TurnEnd {
  readonly status: string;
  readonly error: TurnErrorRead | undefined;
}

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
  let counted: TokenCounts = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  let used = counted;

  const fail = (error: TurnErrorRead) => {
    const message = textOf(error);
    // The error that ends a turn is told twice.
    if (message === lastError) return;
    lastError = message;
    errors += 1;
    onOutput(failureLine(turnId, errors, message));
  };

  /** The counts are of the conversation, and start over when it is compacted. */
  const count = (total: TokenCounts) => {
    const added = (name: keyof TokenCounts) => used[name] + Math.max(0, total[name] - counted[name]);
    used = { inputTokens: added("inputTokens"), cachedInputTokens: added("cachedInputTokens"), outputTokens: added("outputTokens") };
    counted = total;
  };

  const read = (told: Notice) => {
    if (turn === undefined) return void early.push(told);
    const { method, params } = told;
    const about = method === "turn/completed" ? params.turn.id : params.turnId;
    if (params.threadId !== turn.threadId || about !== turn.codexTurnId) return;
    if (method === "item/agentMessage/delta") {
      onOutput({ assistantDelta: params.delta, events: [messageEvent(turnId, params.delta, { append: true, itemId: itemId(params.itemId) })] });
    } else if (method === "item/reasoning/summaryTextDelta") {
      onOutput({
        events: [{ itemId: itemId(params.itemId), itemType: "reasoning", status: "inProgress", title: "Reasoning", detailText: params.delta, appendDelta: true }],
      });
    } else if (method === "item/started" || method === "item/completed") {
      const output = readItem(params.item, itemId, turnId, method === "item/completed" ? "completed" : "inProgress");
      if (output) onOutput(output);
    } else if (method === "thread/tokenUsage/updated") count(params.tokenUsage.total);
    else if (method === "error") fail(params.error);
    else {
      const { status = "", error } = params.turn;
      if (error) fail(error);
      // Codex's cached tokens are among its input tokens.
      onOutput({ events: usageEvents(turnId, { total_tokens: used.inputTokens + used.outputTokens, cache_read_tokens: used.cachedInputTokens }) });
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
