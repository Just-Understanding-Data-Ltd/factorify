/**
 * Agent sessions on the control-plane SQLite database: the canonical session id of each native
 * harness session (a Claude UUID, an agy conversation id, a Codex thread id, a pi file) a worker
 * opened for a run's stage, and the thread events recorded against it.
 */
import { and, asc, desc, eq } from "drizzle-orm";
import { Data, Effect } from "effect";
import { currentProtocol } from "@tx-agent-kit/provider-registry/catalog";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { agentSessions, agentThreads } from "./schema";

export type AgentSession = typeof agentSessions.$inferSelect;
export type AgentThreadRow = typeof agentThreads.$inferSelect;

export interface AgentSessionUpsert {
  readonly sessionId: string;
  readonly runId?: string | undefined;
  readonly stageId?: string | undefined;
  readonly protocol: string;
  readonly providerId: string;
  readonly nativeSessionId: string;
  readonly workspacePath?: string | undefined;
  readonly parentSessionId?: string | undefined;
  readonly forkedFromTurn?: number | undefined;
  readonly status?: string | undefined;
}

export class AgentSessionError extends Data.TaggedError("AgentSessionError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

/** The most recent sessions listed when no run is named. */
const RECENT_SESSION_LIMIT = 100;

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, AgentSessionError> =>
  Effect.try({
    try: body,
    catch: (err) => new AgentSessionError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/** The run's most recently updated session, of one stage when it is named. Joins the caller's transaction. */
export const latestRunSession = (
  db: ControlPlaneSqlite,
  runId: string,
  stageId?: string,
): AgentSession | undefined =>
  db
    .select()
    .from(agentSessions)
    .where(and(eq(agentSessions.run_id, runId), stageId === undefined ? undefined : eq(agentSessions.stage_id, stageId)))
    .orderBy(desc(agentSessions.updated_at))
    .limit(1)
    .get();

/**
 * The run's session with this id, or the run's most recently updated session when no id is given.
 * Joins the caller's transaction.
 */
export const findRunSession = (
  db: ControlPlaneSqlite,
  runId: string,
  sessionId: string | undefined,
): AgentSession | undefined =>
  sessionId
    ? db
        .select()
        .from(agentSessions)
        .where(and(eq(agentSessions.session_id, sessionId), eq(agentSessions.run_id, runId)))
        .get()
    : latestRunSession(db, runId);

/** Open an active session for a run's stage, optionally forked from another. Joins the caller's transaction. */
export const openRunSession = (
  db: ControlPlaneSqlite,
  session: {
    readonly sessionId: string;
    readonly runId: string;
    readonly stageId: string;
    readonly protocol: string;
    readonly providerId: string;
    readonly nativeSessionId: string;
    readonly parentSessionId?: string | null;
    readonly forkedFromTurn?: number | null;
    readonly at: string;
  },
): void => {
  db.insert(agentSessions)
    .values({
      session_id: session.sessionId,
      run_id: session.runId,
      stage_id: session.stageId,
      protocol: currentProtocol(session.protocol),
      provider_id: session.providerId,
      native_session_id: session.nativeSessionId,
      parent_session_id: session.parentSessionId ?? null,
      forked_from_turn: session.forkedFromTurn ?? null,
      status: "active",
      created_at: session.at,
      updated_at: session.at,
    })
    .run();
};

/** Mark a session active again. Joins the caller's transaction. */
export const reactivateSession = (db: ControlPlaneSqlite, sessionId: string, at: string): void => {
  db.update(agentSessions).set({ status: "active", updated_at: at }).where(eq(agentSessions.session_id, sessionId)).run();
};

/** The agent sessions service on the control-plane database. */
export const makeAgentSessions = (db: ControlPlaneSqlite) => ({
  /**
   * Record a session a worker opened, or update it: a repeat refreshes its native id, status and
   * time, and its workspace path when this call names one. Its run, stage and lineage stay.
   */
  upsert: (input: AgentSessionUpsert): Effect.Effect<void, AgentSessionError> =>
    attempt("run", () => {
      const ts = new Date().toISOString();
      const status = input.status ?? "active";
      db.insert(agentSessions)
        .values({
          session_id: input.sessionId,
          run_id: input.runId ?? null,
          stage_id: input.stageId ?? null,
          protocol: currentProtocol(input.protocol),
          provider_id: input.providerId,
          native_session_id: input.nativeSessionId,
          workspace_path: input.workspacePath ?? null,
          parent_session_id: input.parentSessionId ?? null,
          forked_from_turn: input.forkedFromTurn ?? null,
          status,
          created_at: ts,
          updated_at: ts,
        })
        .onConflictDoUpdate({
          target: agentSessions.session_id,
          set: {
            native_session_id: input.nativeSessionId,
            ...(input.workspacePath !== undefined ? { workspace_path: input.workspacePath } : {}),
            status,
            updated_at: ts,
          },
        })
        .run();
    }),

  get: (sessionId: string): Effect.Effect<AgentSession | undefined, AgentSessionError> =>
    attempt("get", () => db.select().from(agentSessions).where(eq(agentSessions.session_id, sessionId)).get()),

  /** The run's sessions, or the 100 most recent of all runs, most recently updated first. */
  list: (runId?: string): Effect.Effect<ReadonlyArray<AgentSession>, AgentSessionError> =>
    attempt("all", () =>
      runId
        ? db.select().from(agentSessions).where(eq(agentSessions.run_id, runId)).orderBy(desc(agentSessions.updated_at)).all()
        : db.select().from(agentSessions).orderBy(desc(agentSessions.updated_at)).limit(RECENT_SESSION_LIMIT).all(),
    ),

  /** A session's thread events in turn order. */
  listThreadEvents: (sessionId: string): Effect.Effect<ReadonlyArray<AgentThreadRow>, AgentSessionError> =>
    attempt("all", () =>
      db
        .select()
        .from(agentThreads)
        .where(eq(agentThreads.session_id, sessionId))
        .orderBy(asc(agentThreads.turn_index), asc(agentThreads.created_at))
        .all(),
    ),
});

export type AgentSessions = ReturnType<typeof makeAgentSessions>;
