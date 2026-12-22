/** Conversations that a run carries on: what was said in them, and whether the agent itself still has them. */
import { statSync } from "node:fs";
import { hostname } from "node:os";
import type { ChatMessage } from "@tx-agent-kit/provider-core";
import type { AgentThread } from "@tx-agent-kit/sdk/protocol";
import { Option, Schema } from "effect";
import type { RunHierarchy } from "./client";

/** A folder on this machine. One removed and made again at the same path is another place. */
export const placeOf = (folder: string): string => `${hostname()}:${statSync(folder, { throwIfNoEntry: false })?.ino ?? "gone"}`;

const decodeAnswerPlace = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ place: Schema.String })));

/** What was said in a session up to a turn, oldest first. A copy starts with its parent's conversation, up to the turn it was made at. */
export const saidUpTo = (
  hierarchy: RunHierarchy,
  sessionId: string,
  turn: number,
  /** Sessions already read, so that a loop in the data ends. */
  read: ReadonlyArray<string> = [],
): ReadonlyArray<ChatMessage> => {
  if (read.includes(sessionId)) return [];
  const session = hierarchy.sessions.find(({ session_id }) => session_id === sessionId);
  return [
    ...(session?.parent_session_id
      ? saidUpTo(hierarchy, session.parent_session_id, session.forked_from_turn ?? Number.POSITIVE_INFINITY, [...read, sessionId])
      : []),
    ...hierarchy.agentThread.flatMap(({ session_id, role, content_text: content, turn_index }): ReadonlyArray<ChatMessage> =>
      session_id === sessionId && turn_index <= turn && (role === "user" || role === "assistant") && content.trim() ? [{ role, content }] : [],
    ),
  ];
};

/** The message a thread ends with; undefined when the run has no such conversation. */
export const answerOf = ({ agentThread }: RunHierarchy, { sessionId, turn }: AgentThread): RunHierarchy["agentThread"][number] | undefined =>
  agentThread.find((message) => message.session_id === sessionId && message.turn_index === turn && message.role === "assistant");

/**
 * Whether the agent's own record of a conversation ends where the thread does, and is within reach. An
 * agent keeps its conversations on its machine and by the folder it worked in.
 */
export const isAtHand = ({ agentThread }: RunHierarchy, answer: RunHierarchy["agentThread"][number], folder: string): boolean => {
  const place = Option.getOrUndefined(decodeAnswerPlace(answer.metadata_json))?.place;
  return place === placeOf(folder) && !agentThread.some(({ session_id, turn_index }) => session_id === answer.session_id && turn_index > answer.turn_index);
};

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
