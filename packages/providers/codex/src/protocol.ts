/**
 * What is read of Codex's messages. Each field is checked against the types Codex makes of itself
 * (./generated), so one that was renamed or changed no longer compiles. At run time only what a turn
 * cannot do without must be there: an odd or a new field never fails one.
 */
import { lenient } from "@factorify/provider-core";
import { Effect, Option, Schema } from "effect";
import type { ServerNotification } from "./generated/ServerNotification";
import type { GetAccountRateLimitsResponse } from "./generated/v2/GetAccountRateLimitsResponse";
import type { McpToolCallError } from "./generated/v2/McpToolCallError";
import type { McpToolCallResult } from "./generated/v2/McpToolCallResult";
import type { Model } from "./generated/v2/Model";
import type { ModelListResponse } from "./generated/v2/ModelListResponse";
import type { ModelServiceTier } from "./generated/v2/ModelServiceTier";
import type { RateLimitSnapshot } from "./generated/v2/RateLimitSnapshot";
import type { RateLimitWindow } from "./generated/v2/RateLimitWindow";
import type { ReasoningEffortOption } from "./generated/v2/ReasoningEffortOption";
import type { SandboxPolicy } from "./generated/v2/SandboxPolicy";
import type { Thread } from "./generated/v2/Thread";
import type { ThreadForkResponse } from "./generated/v2/ThreadForkResponse";
import type { ThreadItem } from "./generated/v2/ThreadItem";
import type { ThreadResumeResponse } from "./generated/v2/ThreadResumeResponse";
import type { ThreadStartResponse } from "./generated/v2/ThreadStartResponse";
import type { ThreadTokenUsage } from "./generated/v2/ThreadTokenUsage";
import type { TokenUsageBreakdown } from "./generated/v2/TokenUsageBreakdown";
import type { Turn } from "./generated/v2/Turn";
import type { TurnError } from "./generated/v2/TurnError";
import type { TurnStartResponse } from "./generated/v2/TurnStartResponse";

/** The fields that `Wire` has too, and that take every value it may put there. */
type Taken<Wire, Fields> = {
  readonly [Name in keyof Fields]: Name extends keyof Wire
    ? Fields[Name] extends { readonly Encoded: infer Encoded }
      ? [Exclude<Wire[Name], undefined>] extends [Encoded]
        ? Fields[Name]
        : never
      : never
    : never;
};

const reading =
  <Wire>() =>
  <const Fields extends Schema.Struct.Fields>(fields: Fields & Taken<Wire, Fields>) =>
    Schema.Struct<Fields>(fields);

const text = lenient(Schema.String);
const orNull = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) => lenient(Schema.NullOr(schema));

const Identified = { id: Schema.String };

export const decodeOpened = Schema.decodeUnknownOption(
  reading<ThreadStartResponse | ThreadResumeResponse | ThreadForkResponse>()({
    thread: reading<Thread>()(Identified),
    sandbox: reading<SandboxPolicy>()({ type: Schema.String }),
    approvalPolicy: Schema.Json,
  }),
);

export const decodeTurnStarted = Schema.decodeUnknownOption(reading<TurnStartResponse>()({ turn: reading<Turn>()(Identified) }));

const decodeModelList = Schema.decodeUnknownOption(reading<ModelListResponse>()({ data: Schema.Array(Schema.Json) }));
const decodeModel = Schema.decodeUnknownOption(
  reading<Model>()({
    id: Schema.String,
    displayName: text,
    hidden: lenient(Schema.Boolean),
    supportedReasoningEfforts: lenient(Schema.Array(reading<ReasoningEffortOption>()({ reasoningEffort: Schema.String, description: text }))),
    defaultReasoningEffort: text,
    serviceTiers: lenient(Schema.Array(reading<ModelServiceTier>()({ id: Schema.String, name: Schema.String, description: text }))),
  }),
);
/** The models in an answer; one that cannot be read does not hide the rest. */
export const modelsIn = (answer: Schema.Json) => Option.map(decodeModelList(answer), ({ data }) => data.flatMap((model) => Option.toArray(decodeModel(model))));

const Window = orNull(reading<RateLimitWindow>()({ usedPercent: Schema.Number, windowDurationMins: orNull(Schema.Number), resetsAt: orNull(Schema.Number) }));
const Snapshot = reading<RateLimitSnapshot>()({ limitId: orNull(Schema.String), primary: Window, secondary: Window });
export const decodeRateLimits = Schema.decodeUnknownOption(
  reading<GetAccountRateLimitsResponse>()({ rateLimits: orNull(Snapshot), rateLimitsByLimitId: orNull(Schema.Record(Schema.String, Snapshot)) }),
);

const TurnErrorRead = reading<TurnError>()({ message: text, additionalDetails: orNull(Schema.String), codexErrorInfo: orNull(Schema.Json) });
export type TurnErrorRead = typeof TurnErrorRead.Type;

const TokenCounts = reading<TokenUsageBreakdown>()({
  inputTokens: Schema.Number,
  cachedInputTokens: Schema.Number,
  /** Missing from an older Codex. */
  cacheWriteInputTokens: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  outputTokens: Schema.Number,
});
export type TokenCounts = typeof TokenCounts.Type;

type ItemOf<Type extends ThreadItem["type"]> = Extract<ThreadItem, { readonly type: Type }>;
const Item = Schema.Union([
  reading<ItemOf<"agentMessage">>()({ type: Schema.Literal("agentMessage"), id: Schema.String, text: Schema.String }),
  reading<ItemOf<"reasoning">>()({ type: Schema.Literal("reasoning"), id: Schema.String, summary: Schema.Array(Schema.String) }),
  reading<ItemOf<"commandExecution">>()({
    type: Schema.Literal("commandExecution"),
    id: Schema.String,
    command: text,
    status: text,
    aggregatedOutput: orNull(Schema.String),
    exitCode: orNull(Schema.Number),
  }),
  reading<ItemOf<"mcpToolCall">>()({
    type: Schema.Literal("mcpToolCall"),
    id: Schema.String,
    tool: text,
    status: text,
    arguments: lenient(Schema.Json),
    result: orNull(reading<McpToolCallResult>()({ content: lenient(Schema.Array(Schema.Json)) })),
    error: orNull(reading<McpToolCallError>()({ message: text })),
  }),
  // Any other kind, which is not shown.
  reading<ThreadItem>()({}),
]);
export type Item = typeof Item.Type;

type ParamsOf<M extends ServerNotification["method"]> = Extract<ServerNotification, { readonly method: M }>["params"];
const OfTurn = { threadId: Schema.String, turnId: Schema.String };
const OfItem = { ...OfTurn, item: Item };
const Delta = { ...OfTurn, itemId: Schema.String, delta: Schema.String };

const notice = <const M extends ServerNotification["method"], S extends Schema.Top>(method: M, params: S) => Schema.Struct({ method: Schema.Literal(method), params });
const Notice = Schema.Union([
  notice("item/agentMessage/delta", reading<ParamsOf<"item/agentMessage/delta">>()(Delta)),
  notice("item/reasoning/summaryTextDelta", reading<ParamsOf<"item/reasoning/summaryTextDelta">>()(Delta)),
  notice("item/started", reading<ParamsOf<"item/started">>()(OfItem)),
  notice("item/completed", reading<ParamsOf<"item/completed">>()(OfItem)),
  notice("thread/tokenUsage/updated", reading<ParamsOf<"thread/tokenUsage/updated">>()({ ...OfTurn, tokenUsage: reading<ThreadTokenUsage>()({ total: TokenCounts, last: TokenCounts }) })),
  notice("error", reading<ParamsOf<"error">>()({ ...OfTurn, error: TurnErrorRead })),
  notice(
    "turn/completed",
    reading<ParamsOf<"turn/completed">>()({ threadId: Schema.String, turn: reading<Turn>()({ ...Identified, status: text, error: orNull(TurnErrorRead) }) }),
  ),
]);
export type Notice = typeof Notice.Type;
/** Nothing for a notice that no turn needs. */
export const decodeNotice = Schema.decodeUnknownOption(Notice);
