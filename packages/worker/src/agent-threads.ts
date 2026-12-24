/** Conversations that a run carries on: what was said in them, and whether the agent itself still has them. */
import { statSync } from "node:fs";
import { hostname } from "node:os";
import { type ChatMessage, type ConversationTotal, ConversationTotalSchema } from "@factorify/provider-core";
import type { AgentThread } from "@factorify/sdk/protocol";
import { pendingOperatorTurn } from "@factorify/application/control-plane/worker";
import { Array as Arr, Option, Schema } from "effect";
import type { AgentMessage, AgentSession, Conversations } from "./client";

/** A folder on this machine. One removed and made again at the same path is another place. */
export const placeOf = (folder: string): string => `${hostname()}:${statSync(folder, { throwIfNoEntry: false })?.ino ?? "gone"}`;

const decodeAnswerPlace = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ place: Schema.String })));

/** Marks a question the factory asked itself, so that it is never taken for an operator's message. */
export const FACTORY_QUESTION = JSON.stringify({ askedBy: "factory" });

const decodeFailedTurn = Schema.decodeUnknownOption(
  // Workers that do not say `failedForNow` still say when it was for want of room.
  Schema.fromJsonString(Schema.Struct({ failedForNow: Schema.optionalKey(Schema.Boolean), rateLimited: Schema.optionalKey(Schema.Boolean) })),
);
const failedForNow = ({ role, metadata_json }: AgentMessage): boolean => {
  const turn = role === "assistant" ? Option.getOrUndefined(decodeFailedTurn(metadata_json)) : undefined;
  return turn?.failedForNow === true || turn?.rateLimited === true;
};

/** The conversations as they were before turns that failed for now, which answered nothing. */
export const withoutFailedTurns = (conversations: Conversations): Conversations => ({
  ...conversations,
  messages: conversations.messages.filter((message) => !failedForNow(message)),
});

/**
 * What an operator wrote to a step and has no answer to, oldest first: every message since the last answer in
 * the conversation they wrote to last. Another question of the step may have had its answer since.
 */
export const waitingFor = ({ messages }: Conversations, stageId: string): ReadonlyArray<AgentMessage> => {
  const isAnswered = ({ session_id, turn_index }: AgentMessage) =>
    messages.some((other) => other.session_id === session_id && other.role !== "user" && other.turn_index > turn_index);
  const waiting = messages.filter(
    (message) =>
      message.stage_id === stageId && message.metadata_json !== FACTORY_QUESTION && pendingOperatorTurn([message]) !== undefined && !isAnswered(message),
  );
  const last = waiting.at(-1);
  return waiting.filter(({ session_id }) => session_id === last?.session_id);
};

/** What was said in a session up to a turn, oldest first. A copy starts with its parent's conversation, up to the turn it was made at. */
export const saidUpTo = (
  conversations: Conversations,
  sessionId: string,
  turn: number,
  /** Sessions already read, so that a loop in the data ends. */
  read: ReadonlyArray<string> = [],
): ReadonlyArray<ChatMessage> => {
  if (read.includes(sessionId)) return [];
  const session = conversations.sessions.find(({ session_id }) => session_id === sessionId);
  return [
    ...(session?.parent_session_id
      ? saidUpTo(conversations, session.parent_session_id, session.forked_from_turn ?? Number.POSITIVE_INFINITY, [...read, sessionId])
      : []),
    ...conversations.messages.flatMap(({ session_id, role, content_text: content, turn_index }): ReadonlyArray<ChatMessage> =>
      session_id === sessionId && turn_index <= turn && (role === "user" || role === "assistant") && content.trim() ? [{ role, content }] : [],
    ),
  ];
};

/** The conversations of an earlier run and those of this one, with only as many of the newest messages as fit. The question that waits for its answer always stays. */
export const joined = (earlier: Conversations, own: Conversations, maxChars: number): Conversations => {
  const messages = [...earlier.messages, ...own.messages];
  let first = messages.length - 1;
  for (let room = maxChars; first > 0; first -= 1) {
    room -= messages[first - 1]?.content_text.length ?? 0;
    if (room < 0) break;
  }
  return { sessions: [...earlier.sessions, ...own.sessions], messages: messages.slice(Math.max(0, first)) };
};

/** The agent's own id for a session, once it has said it. Until then the session has ours in its place. */
export const nativeIdOf = ({ sessions }: Conversations, sessionId: string, providerId: string): string | undefined =>
  sessions.find(({ session_id, provider_id, native_session_id }) => session_id === sessionId && provider_id === providerId && native_session_id !== session_id)?.native_session_id;

/** The configured provider that a conversation was given; undefined when it only says how its agent is talked to. */
export const providerIdOf = (session: AgentSession | undefined): string | undefined =>
  session?.provider_id && session.provider_id !== "agent-bridge" ? session.provider_id : undefined;

/** The message a thread ends with; undefined when the run has no such conversation. */
export const answerOf = ({ messages }: Conversations, { sessionId, turn }: AgentThread): AgentMessage | undefined =>
  messages.find((message) => message.session_id === sessionId && message.turn_index === turn && message.role === "assistant");

/**
 * Whether the agent's own record of a conversation ends where the thread does, and is within reach. An
 * agent keeps its conversations on its machine and by the folder it worked in.
 */
export const isAtHand = ({ messages }: Conversations, answer: AgentMessage, folder: string): boolean => {
  const place = Option.getOrUndefined(decodeAnswerPlace(answer.metadata_json))?.place;
  return place === placeOf(folder) && !messages.some(({ session_id, turn_index }) => session_id === answer.session_id && turn_index > answer.turn_index);
};

const decodeCount = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ nativeSessionId: Schema.String, conversationTotal: ConversationTotalSchema })),
);

/** What an agent's own conversation had come to by its last answer that says so. A turn that failed for now counts as well. */
export const conversationTotalOf = ({ messages }: Conversations, nativeSessionId: string): ConversationTotal | undefined =>
  Arr.findLast(messages, ({ metadata_json }) => Option.filter(decodeCount(metadata_json), (counted) => counted.nativeSessionId === nativeSessionId)).pipe(
    Option.map(({ conversationTotal }) => conversationTotal),
    Option.getOrUndefined,
  );

/** A question with the conversation before it, for an agent that no longer has it, or never did. */
export const withConversation = (said: ReadonlyArray<ChatMessage>, question: string): string =>
  said.length === 0
    ? question
    : [
        "You are carrying on an earlier conversation. Files you made then may be gone. This is what was said:",
        ...said.map(({ role, content }) => (role === "user" ? `<question>\n${content}\n</question>` : `<your-answer>\n${content}\n</your-answer>`)),
        "Now answer this:",
        question,
      ].join("\n\n");
