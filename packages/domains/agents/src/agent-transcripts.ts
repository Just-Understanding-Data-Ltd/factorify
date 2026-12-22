/**
 * Agent transcripts on the control-plane SQLite database: the messages of a run's agent sessions
 * (a forked session reads through to the turns it was forked from), the live items an agent
 * streams, and compacting a session's context.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNotNull, lte, max } from "drizzle-orm";
import { Data, Effect, Option, Schema } from "effect";
import { resolveRunAttachments } from "@tx-agent-kit/factory-runs";
import { currentProtocol } from "@tx-agent-kit/provider-registry/catalog";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { findRunSession } from "./agent-sessions";
import { agentMessages, agentStreamItems } from "./schema";

export type AgentMessage = typeof agentMessages.$inferSelect;
export type NewAgentMessage = typeof agentMessages.$inferInsert;
export type AgentStreamItem = typeof agentStreamItems.$inferSelect;

export interface AgentMessageInput {
  readonly sessionId: string;
  readonly stageId: string;
  readonly role: string;
  readonly mode?: string | undefined;
  readonly contentText: string;
  /** Artifacts of the run to attach: images and clips, at most MAX_RUN_ATTACHMENTS. */
  readonly attachmentIds?: ReadonlyArray<string> | undefined;
  readonly metadataJson?: string | undefined;
}

/** A stream item to create, or to update when the run already has one with `itemId`. */
export interface AgentStreamItemInput {
  readonly itemId?: string | undefined;
  readonly sessionId: string;
  readonly stageId: string;
  readonly protocol?: string | undefined;
  readonly turnIndex?: number | undefined;
  readonly itemType: string;
  readonly status?: string | undefined;
  readonly title?: string | undefined;
  readonly detailText?: string | undefined;
  /** Append `detailText` to the stored text instead of replacing it. */
  readonly appendDelta?: boolean | undefined;
  readonly payloadJson?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly usedTokens?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly cachedTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
}

export interface SessionCompactionInput {
  /** The session to compact; the run's most recently updated session when absent. */
  readonly sessionId?: string | undefined;
  readonly stageId?: string | undefined;
  /** Recent turns kept as they are, clamped to 1..10 (default 2). */
  readonly keepRecentTurns?: number | undefined;
  readonly summaryNote?: string | undefined;
}

export interface SessionCompaction {
  readonly item: AgentStreamItem;
  readonly sessionId: string;
  readonly stageId: string;
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly maxTokens: number;
  readonly compactedCount: number;
}

export interface TranscriptFilter {
  readonly sessionId?: string | undefined;
  readonly stageId?: string | undefined;
}

export class AgentTranscriptError extends Data.TaggedError("AgentTranscriptError")<{
  readonly code: "bad_request" | "conflict" | "db_error";
  readonly message: string;
}> {}

/** How many sessions a forked transcript reads back through. */
const MAX_FORK_CHAIN = 16;

const IMMEDIATE = { behavior: "immediate" } as const;

const newId = (prefix: string): string => `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

/** The highest turn index recorded in a run's session, or undefined when it has none. */
export const lastTurnIndex = (db: ControlPlaneSqlite, runId: string, sessionId: string): number | undefined =>
  db
    .select({ m: max(agentMessages.turn_index) })
    .from(agentMessages)
    .where(and(eq(agentMessages.run_id, runId), eq(agentMessages.session_id, sessionId)))
    .get()?.m ?? undefined;

/** Record a message, in the caller's transaction. */
export const insertAgentMessage = (db: ControlPlaneSqlite, message: NewAgentMessage): AgentMessage =>
  db.insert(agentMessages).values(message).returning().get();

const NOTHING_LEFT_TO_ANSWER = "The run finished, and no step was left to answer this message. Send the run back to a step to ask it there.";

const decodeFactoryQuestion = Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ askedBy: Schema.Literal("factory") })));

/** Whether an operator still waits for an answer to this message, when it is the last one of its step. */
const awaitsAnswer = (message: AgentMessage): boolean =>
  message.role === "user" &&
  // A step asked this one itself.
  Option.isNone(decodeFactoryQuestion(message.metadata_json)) &&
  (message.content_text.trim() !== "" || !["", "[]"].includes(message.attachments_json));

/**
 * Close the messages an operator sent that no step of a finished run answered, with a note that says
 * so. Joins the caller's transaction. Returns how many it closed.
 */
export const closeWaitingMessages = (db: ControlPlaneSqlite, runId: string, at: string): number => {
  const messages = db
    .select()
    .from(agentMessages)
    .where(eq(agentMessages.run_id, runId))
    .orderBy(asc(agentMessages.created_at), asc(agentMessages.turn_index))
    .all();
  const waiting = [...new Map(messages.map((message) => [message.stage_id, message])).values()].filter(awaitsAnswer);
  for (const { session_id, stage_id } of waiting) {
    insertAgentMessage(db, {
      id: newId("msg"),
      session_id,
      run_id: runId,
      stage_id,
      turn_index: (lastTurnIndex(db, runId, session_id) ?? -1) + 1,
      role: "system",
      content_text: NOTHING_LEFT_TO_ANSWER,
      created_at: at,
    });
  }
  return waiting.length;
};

/**
 * The sessions a session's transcript reads through, oldest ancestor first, each with the last
 * turn its child kept (null for the session itself: all of its turns).
 */
const forkChain = (
  db: ControlPlaneSqlite,
  runId: string,
  sessionId: string,
): ReadonlyArray<{ readonly sessionId: string; readonly maxTurn: number | null }> => {
  const chain: Array<{ readonly sessionId: string; readonly maxTurn: number | null }> = [];
  const seen = new Set<string>();
  let current: string | null = sessionId;
  let maxTurn: number | null = null;
  while (current && !seen.has(current) && chain.length < MAX_FORK_CHAIN) {
    seen.add(current);
    chain.push({ sessionId: current, maxTurn });
    const origin = findRunSession(db, runId, current);
    if (!origin?.parent_session_id) break;
    maxTurn = origin.forked_from_turn;
    current = origin.parent_session_id;
  }
  return chain.reverse();
};

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, AgentTranscriptError> =>
  Effect.try({
    try: body,
    catch: (err) => new AgentTranscriptError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/** Fails with the rule a transaction body reported, or succeeds with its value. */
const orRuleFailure = <A>(
  result: { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: AgentTranscriptError },
): Effect.Effect<A, AgentTranscriptError> => (result.ok ? Effect.succeed(result.value) : Effect.fail(result.error));

/** The agent transcript service on the control-plane database. */
export const makeAgentTranscripts = (db: ControlPlaneSqlite) => ({
  /**
   * A run's messages. For a session: its turns, preceded by the turns of the sessions it was forked
   * from up to the fork point. For a stage: that stage's turns in order. Otherwise every message.
   */
  listMessages: (runId: string, filter?: TranscriptFilter): Effect.Effect<ReadonlyArray<AgentMessage>, AgentTranscriptError> =>
    attempt("tx", () =>
      db.transaction((tx) => {
        const { sessionId, stageId } = filter ?? {};
        if (sessionId) {
          return forkChain(tx, runId, sessionId).flatMap((segment) =>
            tx
              .select()
              .from(agentMessages)
              .where(
                and(
                  eq(agentMessages.run_id, runId),
                  eq(agentMessages.session_id, segment.sessionId),
                  segment.maxTurn !== null ? lte(agentMessages.turn_index, segment.maxTurn) : undefined,
                ),
              )
              .orderBy(asc(agentMessages.turn_index), asc(agentMessages.created_at))
              .all(),
          );
        }
        if (stageId) {
          return tx
            .select()
            .from(agentMessages)
            .where(and(eq(agentMessages.run_id, runId), eq(agentMessages.stage_id, stageId)))
            .orderBy(asc(agentMessages.turn_index), asc(agentMessages.created_at))
            .all();
        }
        return tx
          .select()
          .from(agentMessages)
          .where(eq(agentMessages.run_id, runId))
          .orderBy(asc(agentMessages.created_at), asc(agentMessages.turn_index))
          .all();
      }, IMMEDIATE),
    ),

  /** Record the next turn of a session, with its attachments resolved against the run's artifacts. */
  recordMessage: (runId: string, input: AgentMessageInput): Effect.Effect<AgentMessage, AgentTranscriptError> =>
    attempt("tx", () =>
      db.transaction((tx) => {
        const resolved = resolveRunAttachments(tx, runId, input.attachmentIds ?? [], "turn");
        if (!resolved.ok) {
          return { ok: false as const, error: new AgentTranscriptError({ code: "bad_request", message: resolved.message }) };
        }
        const value = insertAgentMessage(tx, {
          id: newId("msg"),
          session_id: input.sessionId,
          run_id: runId,
          stage_id: input.stageId,
          turn_index: (lastTurnIndex(tx, runId, input.sessionId) ?? -1) + 1,
          role: input.role,
          mode: input.mode ?? "normal",
          content_text: input.contentText,
          attachments_json: JSON.stringify(resolved.attachments),
          metadata_json: input.metadataJson ?? "{}",
          created_at: new Date().toISOString(),
        });
        return { ok: true as const, value };
      }, IMMEDIATE),
    ).pipe(Effect.flatMap(orRuleFailure)),

  /** A run's stream items in the order they were created, for one session, else one stage. */
  listStreamItems: (runId: string, filter?: TranscriptFilter): Effect.Effect<ReadonlyArray<AgentStreamItem>, AgentTranscriptError> =>
    attempt("all", () =>
      db
        .select()
        .from(agentStreamItems)
        .where(
          and(
            eq(agentStreamItems.run_id, runId),
            filter?.sessionId
              ? eq(agentStreamItems.session_id, filter.sessionId)
              : filter?.stageId
                ? eq(agentStreamItems.stage_id, filter.stageId)
                : undefined,
          ),
        )
        .orderBy(asc(agentStreamItems.created_at))
        .all(),
    ),

  /**
   * Create a stream item, or update the run's item with `itemId`: a field left out keeps its
   * stored value. An item id another run already uses is a conflict.
   */
  upsertStreamItem: (runId: string, input: AgentStreamItemInput): Effect.Effect<AgentStreamItem, AgentTranscriptError> =>
    attempt("tx", () =>
      db.transaction((tx) => {
        const ts = new Date().toISOString();
        const id = input.itemId ?? newId("itm");
        const stored = tx.select().from(agentStreamItems).where(eq(agentStreamItems.id, id)).get();
        if (stored && stored.run_id !== runId) {
          return {
            ok: false as const,
            error: new AgentTranscriptError({ code: "conflict", message: `Stream item "${id}" belongs to another run` }),
          };
        }
        if (!stored) {
          const value = tx
            .insert(agentStreamItems)
            .values({
              id,
              run_id: runId,
              session_id: input.sessionId,
              stage_id: input.stageId,
              protocol: currentProtocol(input.protocol ?? "claude-agent-rpc"),
              turn_index: input.turnIndex ?? 0,
              item_type: input.itemType,
              status: input.status ?? "completed",
              title: input.title ?? "",
              detail_text: input.detailText ?? "",
              payload_json: input.payloadJson ?? "{}",
              duration_ms: input.durationMs ?? null,
              used_tokens: input.usedTokens ?? null,
              max_tokens: input.maxTokens ?? null,
              cached_tokens: input.cachedTokens ?? null,
              reasoning_tokens: input.reasoningTokens ?? null,
              created_at: ts,
              updated_at: ts,
            })
            .returning()
            .get();
          return { ok: true as const, value };
        }
        const value = tx
          .update(agentStreamItems)
          .set({
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
            detail_text:
              input.appendDelta && input.detailText
                ? `${stored.detail_text}${input.detailText}`
                : (input.detailText ?? stored.detail_text),
            ...(input.payloadJson !== undefined ? { payload_json: input.payloadJson } : {}),
            ...(input.durationMs !== undefined ? { duration_ms: input.durationMs } : {}),
            ...(input.usedTokens !== undefined ? { used_tokens: input.usedTokens } : {}),
            ...(input.maxTokens !== undefined ? { max_tokens: input.maxTokens } : {}),
            ...(input.cachedTokens !== undefined ? { cached_tokens: input.cachedTokens } : {}),
            ...(input.reasoningTokens !== undefined ? { reasoning_tokens: input.reasoningTokens } : {}),
            updated_at: ts,
          })
          .where(and(eq(agentStreamItems.id, id), eq(agentStreamItems.run_id, runId)))
          .returning()
          .get();
        return { ok: true as const, value };
      }, IMMEDIATE),
    ).pipe(Effect.flatMap(orRuleFailure)),

  /**
   * Compact a session's context: record a context_compaction stream item that summarises the older
   * turns and keeps the recent ones, with the token estimate before and after.
   */
  compactSession: (runId: string, input: SessionCompactionInput): Effect.Effect<SessionCompaction, AgentTranscriptError> =>
    attempt("tx", () =>
      db.transaction((tx) => {
        const ts = new Date().toISOString();
        const session = findRunSession(tx, runId, input.sessionId);
        const sessionId = input.sessionId ?? session?.session_id ?? `ses_${runId.slice(0, 10)}`;
        const stageId = input.stageId ?? session?.stage_id ?? "generate";
        const protocol = session?.protocol ?? "claude-agent-rpc";

        const turns = tx
          .select({ content_text: agentMessages.content_text })
          .from(agentMessages)
          .where(and(eq(agentMessages.run_id, runId), eq(agentMessages.session_id, sessionId)))
          .all();
        const latestUsage = tx
          .select({ used_tokens: agentStreamItems.used_tokens, max_tokens: agentStreamItems.max_tokens })
          .from(agentStreamItems)
          .where(
            and(
              eq(agentStreamItems.run_id, runId),
              eq(agentStreamItems.session_id, sessionId),
              isNotNull(agentStreamItems.used_tokens),
            ),
          )
          .orderBy(desc(agentStreamItems.updated_at))
          .limit(1)
          .get();

        const charTokens = Math.max(2400, Math.round(turns.reduce((acc, turn) => acc + turn.content_text.length, 0) / 3.5));
        const beforeTokens = latestUsage?.used_tokens ?? charTokens;
        const maxTokens = latestUsage?.max_tokens ?? 200_000;
        const keepRecent = Math.max(1, Math.min(10, input.keepRecentTurns ?? 2));
        const compactedCount = Math.max(0, turns.length - keepRecent);
        const afterTokens = Math.max(1200, Math.round(beforeTokens * 0.28));
        const summary =
          input.summaryNote?.trim() ||
          `Compacted ${compactedCount > 0 ? `${compactedCount} earlier turns` : "working context"} (${Math.round(beforeTokens / 1000)}k -> ${Math.round(afterTokens / 1000)}k tokens)`;

        const item = tx
          .insert(agentStreamItems)
          .values({
            id: newId("cmp"),
            run_id: runId,
            session_id: sessionId,
            stage_id: stageId,
            protocol,
            turn_index: turns.length,
            item_type: "context_compaction",
            status: "completed",
            title: "Context compacted",
            detail_text: summary,
            payload_json: JSON.stringify({ beforeTokens, afterTokens, maxTokens, compactedCount, keepRecent }),
            used_tokens: afterTokens,
            max_tokens: maxTokens,
            created_at: ts,
            updated_at: ts,
          })
          .returning()
          .get();
        return { item, sessionId, stageId, beforeTokens, afterTokens, maxTokens, compactedCount };
      }, IMMEDIATE),
    ),
});

export type AgentTranscripts = ReturnType<typeof makeAgentTranscripts>;
