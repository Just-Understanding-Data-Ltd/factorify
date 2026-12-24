/**
 * Agent sessions on the control-plane SQLite database: the canonical session id of each native
 * harness session (a Claude UUID, an agy conversation id, a Codex thread id, a pi file) a worker
 * opened for a run's stage.
 */
import { and, desc, eq, getColumns, gte, inArray, max, ne, sql, sum } from "drizzle-orm";
import type { Effect } from "effect";
import { currentProtocol } from "@factorify/provider-registry/catalog";
import { holdsRunLease } from "@domains/factory-runs";
import { factoryRuns } from "@domains/factory-runs/schema";
import { attempt, type ControlPlaneError, type ControlPlaneSqlite, inTransaction, refuse } from "@factorify/runtime";
import { agentSessions, agentStreamItems } from "./schema";
import type { SessionUpsertInput, TranscriptWriter } from "./transcript-inputs";

type AgentSession = typeof agentSessions.$inferSelect;

/** A session, the run it is of, and what came of it so far. */
type ListedSession = AgentSession & {
  /** What its run makes and how that stands. Null when it is of no run, or that is gone. */
  readonly run_title: string | null;
  readonly run_status: string | null;
  /** How long the agent worked on the answers that are over, and since when it works on the next. */
  readonly worked_ms: number | null;
  readonly working_since: string | null;
  /** What the agent said last of how much it has in mind, and of how much it can have. */
  readonly used_tokens: number | null;
  readonly max_tokens: number | null;
};

/** Why the writer may not write to the run's conversations: it says who it is, and no longer holds the run. */
export const refuseReplaced = (db: ControlPlaneSqlite, runId: string | undefined, { workerId, attempt }: TranscriptWriter): ControlPlaneError | undefined =>
  runId === undefined || workerId === undefined || attempt === undefined || holdsRunLease(db, { runId, workerId, attempt, at: new Date().toISOString() })
    ? undefined
    : refuse("conflict", `Worker ${workerId} does not hold attempt ${attempt} of run ${runId}`);

/** The most recent sessions listed when no run is named. */
const RECENT_SESSION_LIMIT = 100;

/** The run's sessions, or the most recent ones of all runs, the last used first. */
const listed = (db: ControlPlaneSqlite, runId: string | undefined) =>
  db
    .select()
    .from(agentSessions)
    .where(runId ? eq(agentSessions.run_id, runId) : undefined)
    .orderBy(desc(agentSessions.updated_at))
    // One below 0 is none.
    .limit(runId ? -1 : RECENT_SESSION_LIMIT);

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

/** Those of these runs in which an agent has a conversation that it can go on with. Until its provider has named it, it has our own id. */
export const runsWithConversation = (db: ControlPlaneSqlite, runIds: ReadonlyArray<string>): ReadonlySet<string> =>
  new Set(
    db
      .selectDistinct({ runId: agentSessions.run_id })
      .from(agentSessions)
      .where(and(inArray(agentSessions.run_id, [...runIds]), ne(agentSessions.native_session_id, agentSessions.session_id)))
      .all()
      .flatMap(({ runId }) => runId ?? []),
  );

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
  upsert: (input: SessionUpsertInput): Effect.Effect<void, ControlPlaneError> =>
    inTransaction(db, (tx) => {
      const refused = refuseReplaced(tx, input.runId, input);
      if (refused) return refused;
      const ts = new Date().toISOString();
      const status = input.status ?? "active";
      tx.insert(agentSessions)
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
            workspace_path: input.workspacePath,
            status,
            updated_at: ts,
          },
        })
        .run();
    }),

  get: (sessionId: string): Effect.Effect<AgentSession | undefined, ControlPlaneError> =>
    attempt("get", () => db.select().from(agentSessions).where(eq(agentSessions.session_id, sessionId)).get()),

  /** The run's sessions, or the 100 most recent of all runs, most recently updated first. */
  list: (runId?: string): Effect.Effect<ReadonlyArray<AgentSession>, ControlPlaneError> => attempt("all", () => listed(db, runId).all()),

  /** The same sessions for a person who looks for one: with the run each is of, and how far it has come. */
  listInDetail: (runId?: string): Effect.Effect<ReadonlyArray<ListedSession>, ControlPlaneError> =>
    attempt("all", () => {
      // Picked first, so that what was done is looked up for these only.
      const session = listed(db, runId).as("session");
      const { created_at, duration_ms, item_type, max_tokens, session_id, status, used_tokens } = agentStreamItems;
      /** The items of a turn's answer: each one's time is that of its turn. */
      const answers = and(eq(session_id, session.session_id), eq(item_type, "message_delta"));
      const lastTold = (figure: typeof used_tokens, least: number) =>
        sql`${db
          .select({ figure })
          .from(agentStreamItems)
          // What stands beside a compaction was guessed.
          .where(and(eq(session_id, session.session_id), ne(item_type, "context_compaction"), gte(figure, least)))
          .orderBy(desc(created_at))
          .limit(1)}`.mapWith(Number);
      return db
        .select({
          ...getColumns(session),
          run_title: factoryRuns.title,
          run_status: factoryRuns.status,
          worked_ms: sql`${db.select({ ms: sum(duration_ms) }).from(agentStreamItems).where(answers)}`.mapWith(Number),
          working_since: sql`${db.select({ at: max(created_at) }).from(agentStreamItems).where(and(answers, eq(status, "inProgress")))}`.mapWith(String),
          used_tokens: lastTold(used_tokens, 0),
          max_tokens: lastTold(max_tokens, 1),
        })
        .from(session)
        .leftJoin(factoryRuns, eq(factoryRuns.id, session.run_id))
        .orderBy(desc(session.updated_at))
        .all();
    }),
});

export type AgentSessions = ReturnType<typeof makeAgentSessions>;
