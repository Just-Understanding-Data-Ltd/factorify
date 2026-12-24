/** The conversations of runs with their agents, by the names and in the words that a person knows them by. */
import { findModel, type ProviderModel } from "@factorify/provider-core/model";
import { infoForProtocol } from "@factorify/provider-registry/catalog";
import type { AskedAgent, RunEntry } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { inPercent } from "./format";
import type { SessionRow } from "./types";

export interface NamedConversation {
  readonly session: SessionRow;
  readonly step: string;
  /** Which one of its step it is; empty when the step has no other. */
  readonly name: string;
}

/** Whether a conversation is no copy. One that goes on from an earlier run is none either, though it names that one. */
export const isOriginal = ({ forked_from_turn }: Pick<SessionRow, "forked_from_turn">): boolean => forked_from_turn === null;

/** The conversations in the order in which they began, each by the step that asked and, if that has several, which one it is. */
export const conversationsOf = (sessions: ReadonlyArray<SessionRow>): ReadonlyArray<NamedConversation> => {
  const inOrder = [...sessions].sort((one, other) => one.created_at.localeCompare(other.created_at));
  const byId = new Map(inOrder.map((session) => [session.session_id, session]));
  /** What a conversation was first copied from: itself when it is no copy, or when that is gone. */
  const originOf = (session: SessionRow): SessionRow => {
    const seen = new Set<SessionRow>();
    let at = session;
    while (!seen.has(at)) {
      seen.add(at);
      at = byId.get(at.parent_session_id ?? "") ?? at;
    }
    return at;
  };

  const steps = new Set(inOrder.map(({ stage_id }) => stage_id ?? ""));
  return [...steps].flatMap((step) => {
    const all = inOrder.filter(({ stage_id }) => (stage_id ?? "") === step);
    const [originals, copies] = [all.filter(isOriginal), all.filter((session) => !isOriginal(session))];
    return all.map((session): NamedConversation => {
      if (isOriginal(session)) {
        return { session, step, name: originals.length > 1 ? `Conversation ${originals.indexOf(session) + 1}` : copies.length > 0 ? "Original" : "" };
      }
      const origin = originOf(session);
      const same = copies.filter((copy) => originOf(copy) === origin);
      const copy = same.length > 1 || originals.length <= 1 ? `Copy ${same.indexOf(session) + 1}` : "Copy";
      return { session, step, name: originals.length > 1 && originals.includes(origin) ? `${copy} of conversation ${originals.indexOf(origin) + 1}` : copy };
    });
  });
};

/** The conversation that is meant: the one that is named, or else the newest of the step. */
export const conversationAt = (
  conversations: ReadonlyArray<NamedConversation>,
  { sessionId, stageId }: { readonly sessionId: string | null; readonly stageId: string },
): NamedConversation | null =>
  conversations.find(({ session }) => session.session_id === sessionId) ??
  conversations
    .filter(({ step }) => stageId === "" || step === stageId)
    .sort((one, other) => one.session.created_at.localeCompare(other.session.created_at))
    .at(-1) ??
  null;

export type ConversationState = "working" | "waiting" | "done" | "failed" | "stopped";
export const STATE_WORDS: Readonly<Record<ConversationState, string>> = {
  working: "Working",
  waiting: "Waiting for a worker",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

/** What goes on in a conversation. One that is told as active goes on only while a worker has its run, or is to take it. */
export const conversationState = ({ status }: Pick<SessionRow, "status">, runStatus: string): ConversationState => {
  if (status === "completed") return "done";
  if (status === "failed") return "failed";
  if (status === "active" && runStatus === "running") return "working";
  return status === "active" && runStatus === "queued" ? "waiting" : "stopped";
};

/** The agents that were asked in the try of the step to which a conversation belongs: the first one that ended after it began. */
export const agentsAsked = (entries: ReadonlyArray<RunEntry>, { stage_id, created_at }: Pick<SessionRow, "stage_id" | "created_at">): ReadonlyArray<AskedAgent> =>
  entries
    .filter(({ name, finishedAt }) => name === stage_id && (finishedAt === null || finishedAt >= created_at))
    .sort((one, other) => one.startedSeq - other.startedSeq)[0]?.agents ?? [];

/** An agent by its own name, such as "Claude Code". */
export const agentName = ({ protocol, provider_id }: Pick<SessionRow, "protocol" | "provider_id">): string => infoForProtocol(protocol)?.displayName ?? (provider_id || protocol);

/** An agent with its model as its maker calls it, unless nobody knows which one it was. `agents` are those that the step asked. */
export const agentInWords = (
  session: Pick<SessionRow, "protocol" | "provider_id">,
  agents: ReadonlyArray<AskedAgent>,
  providers: ReadonlyArray<{ readonly providerId: string; readonly offered?: { readonly models: ReadonlyArray<ProviderModel> } | null }>,
): string => {
  const same = agents.filter(({ instanceId }) => instanceId === session.provider_id);
  const [asked] = same;
  if (asked?.model === undefined || new Set(same.map(({ model }) => model)).size > 1) return agentName(session);
  const models = providers.find(({ providerId }) => providerId === session.provider_id)?.offered?.models ?? [];
  return [agentName(session), findModel(models, asked.model)?.label ?? asked.model, ...(asked.reasoning === undefined ? [] : [`${asked.reasoning} reasoning`])].join(", ");
};

/** What an agent can keep in mind when it does not say. */
const USUAL_CONTEXT = 200_000;

const inShort = (tokens: number): string => {
  if (tokens < 1000) return String(tokens);
  const [amount, unit] = tokens < 1_000_000 ? [tokens / 1000, "k"] : [tokens / 1_000_000, "M"];
  return `${Number(amount.toFixed(amount < 10 ? 1 : 0))}${unit}`;
};

/** How much of what an agent can keep in mind is used: in words and, if the whole is known, as a share of it. */
export const ContextUseSchema = Schema.Struct({ percent: Schema.NullOr(Schema.Number), text: Schema.String });
export type ContextUse = typeof ContextUseSchema.Type;

/** Null when the agent does not say. */
export const contextOf = (used: number | null, most: number | null): ContextUse | null => {
  if (used === null) return null;
  const whole = most ?? (used <= USUAL_CONTEXT ? USUAL_CONTEXT : null);
  if (whole === null) return { percent: null, text: `${inShort(used)} tokens` };
  return { percent: inPercent(used / whole), text: `${inShort(used)} of ${inShort(whole)} tokens` };
};
