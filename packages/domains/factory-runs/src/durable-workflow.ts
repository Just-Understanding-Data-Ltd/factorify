/**
 * The durable workflow state of runs on the control-plane SQLite database: named signals, approval
 * gates and the journal.
 *
 * - A signal sent before anyone waits is buffered as `delivered` until a workflow waits for it; a
 *   wait before the signal registers a `waiting` row that the send fulfils (run-waits.ts).
 * - A human approval is a signal too ("human_approval" or "human_approval:<gateId>"): delivering one
 *   resolves the run's pending gate exactly as the approvals route does, through one function. One that
 *   no review waits for is a conflict, never kept for later. A decision on a gate whose run no longer
 *   waits for review supersedes the gate and is refused.
 * - Signals of one name are consumed in send order, a repeated request id returns the first signal,
 *   and the payload size and open signals per run are bounded by the caller's configured limits.
 * - Names starting "__" are the control plane's own (a running run's `__cancel` request): a client
 *   may not send one.
 * - A finished run takes no more signals: a send to a run in a terminal status is a conflict, and the
 *   run's waiting signals timed out when it finished (`transitionRun`).
 * - The clock sweep finishes the timers of typed workflows that are due and wakes the runs that sleep on
 *   them. Forgotten entries stay in the journal; only retention deletes rows.
 *
 * Writes to factory_runs and annotations go through their domains' interim functions, inside the
 * same BEGIN IMMEDIATE transaction.
 */
import { and, asc, count, desc, eq, inArray, like, or, sql, type SQL } from "drizzle-orm";
import { Effect, Option } from "effect";
import { attempt, ControlPlaneError, type ControlPlaneSqlite, decodeJson, inTransaction, refuse } from "@factorify/runtime";
import { HUMAN_APPROVAL_SIGNAL, type RunEntry } from "@factorify/sdk/protocol";
import { applyApprovalDecision, type ApprovalGate, checkDecision, withRewindTarget } from "./approval-gates";
import { runStatus } from "./control-plane-runs";
import { type ApprovalDecision, isHumanApprovalSignal, parseHumanApprovalSignalPayload } from "./human-approval";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { wakeForAnswer } from "./run-state-machine";
import { TERMINAL_RUN_STATUSES } from "./run-status";
import { listRunEntries } from "./run-entries";
import { insertSignal, oldestSignal } from "./run-scope";
import { answerWithSignal, misfit, openSignalWait, ringDueTimers } from "./run-waits";
import { approvalGates, workflowJournal, workflowSignals } from "./schema";

export type WorkflowSignal = typeof workflowSignals.$inferSelect;
export type JournalEntry = typeof workflowJournal.$inferSelect;

/** How much signal state one run may hold (config [runs]). */
export interface SignalLimits {
  /** Waiting and delivered signals a run may hold before a send that would add one is refused. */
  readonly maxOpenSignalsPerRun: number;
  /** The largest payload a send may carry, in UTF-8 bytes. */
  readonly signalPayloadMaxBytes: number;
}

/** Signal names with this prefix belong to the control plane (a cancel request); clients may not send them. */
const RESERVED_SIGNAL_PREFIX = "__";

const reservedNameError = (signalName: string): ControlPlaneError | undefined =>
  signalName.trim().startsWith(RESERVED_SIGNAL_PREFIX)
    ? refuse("bad_request", `Signal "${signalName.trim()}" uses the reserved prefix "${RESERVED_SIGNAL_PREFIX}"`)
    : undefined;

export interface SendSignalParams {
  readonly runId: string;
  readonly signalName: string;
  readonly payloadJson?: string | undefined;
  readonly sender?: string | undefined;
  readonly note?: string | undefined;
  readonly stageId?: string | undefined;
  readonly wakeRun?: boolean | undefined;
  /** The sender's id for this send: a repeat with the same id on the same run returns the first signal. */
  readonly requestId?: string | undefined;
  readonly limits: SignalLimits;
}

export interface SendSignalResult {
  readonly signal: WorkflowSignal;
  readonly matchedWaiter: boolean;
  readonly resolvedApprovalId: string | null;
  readonly nextRunStatus: string | null;
  /** True when the request id was already used: the stored signal is returned and nothing is written. */
  readonly duplicate: boolean;
  /** The run transitions the signal caused (a decision or a wake), to announce after commit. */
  readonly events: ReadonlyArray<FactoryEventEnvelope>;
}

const nowIso = () => new Date().toISOString();

/** A conflict when the run is in a terminal status: a finished run takes no more signals (INV-DUR-011). */
const finishedRunRefusal = (db: ControlPlaneSqlite, runId: string): ControlPlaneError | undefined => {
  const status = runStatus(db, runId);
  return TERMINAL_RUN_STATUSES.some((terminal) => terminal === status)
    ? refuse("conflict", `Run "${runId}" is ${status}: no signal can be sent to it`)
    : undefined;
};

/** A plain "human_approval" signal answers any gate's waiter; every other name matches only itself. */
const signalNameMatches = (signalName: string): SQL | undefined =>
  signalName === HUMAN_APPROVAL_SIGNAL
    ? or(eq(workflowSignals.signal_name, signalName), like(workflowSignals.signal_name, `${HUMAN_APPROVAL_SIGNAL}:%`))
    : eq(workflowSignals.signal_name, signalName);

/** Signals a run holds that are not yet consumed or timed out. */
const openSignalCount = (db: ControlPlaneSqlite, runId: string): number =>
  db
    .select({ n: count() })
    .from(workflowSignals)
    .where(and(eq(workflowSignals.run_id, runId), inArray(workflowSignals.status, ["waiting", "delivered"])))
    .get()?.n ?? 0;

/** Deliver a signal: fulfil the oldest matching waiter, or buffer a new delivered row. */
const deliverSignal = (
  db: ControlPlaneSqlite,
  waiting: WorkflowSignal | undefined,
  params: {
    readonly runId: string;
    readonly signalName: string;
    readonly payloadJson: string;
    readonly sender: string;
    readonly note: string | null;
    readonly stageId: string | undefined;
    readonly requestId: string | null;
  },
  at: string,
): WorkflowSignal => {
  const sent = {
    status: "delivered",
    payload_json: params.payloadJson,
    sender: params.sender,
    note: params.note ?? waiting?.note,
    stage_id: params.stageId ?? waiting?.stage_id,
    delivered_at: at,
    request_id: params.requestId,
  } as const;
  return waiting
    ? db.update(workflowSignals).set(sent).where(eq(workflowSignals.id, waiting.id)).returning().get()
    : insertSignal(db, { ...sent, run_id: params.runId, signal_name: params.signalName, created_at: at });
};

/**
 * The pending gate a human-approval signal answers: the gate its waiter was registered for, else
 * the gate its name targets ("human_approval:<gateId>"), else the run's oldest pending gate.
 */
const pendingGateForSignal = (
  db: ControlPlaneSqlite,
  runId: string,
  signalName: string,
  linkedApprovalId: string | null,
) => {
  const gateIdFromName = signalName.includes(":") ? signalName.slice(signalName.indexOf(":") + 1) : null;
  const target = linkedApprovalId
    ? eq(approvalGates.id, linkedApprovalId)
    : gateIdFromName
      ? and(eq(approvalGates.run_id, runId), eq(approvalGates.gate_id, gateIdFromName))
      : eq(approvalGates.run_id, runId);
  return db
    .select({
      id: approvalGates.id,
      run_id: approvalGates.run_id,
      factory_id: approvalGates.factory_id,
      gate_id: approvalGates.gate_id,
    })
    .from(approvalGates)
    .where(and(target, eq(approvalGates.status, "pending")))
    .orderBy(asc(approvalGates.created_at))
    .limit(1)
    .get();
};

/** A human-approval signal as the decision of a review that waits, with what a rewind forgets. Kept for later, it would approve work nobody has seen. */
const readDecision = (
  db: ControlPlaneSqlite,
  sent: {
    readonly runId: string;
    readonly signalName: string;
    readonly payloadJson: string;
    readonly sender: string;
    readonly note: string | null;
    readonly linkedApprovalId: string | null;
    readonly at: string;
  },
) => {
  const given = parseHumanApprovalSignalPayload(sent.payloadJson, sent.sender, sent.note ?? undefined);
  if (!given) return refuse("bad_request", `The payload of "${sent.signalName}" is not a review decision`);
  const gate = pendingGateForSignal(db, sent.runId, sent.signalName, sent.linkedApprovalId);
  if (!gate) return refuse("conflict", `No review of run "${sent.runId}" waits for this decision`);
  const decision = withRewindTarget(db, gate, given);
  const rewind = checkDecision(db, gate, decision, sent.at);
  return rewind instanceof ControlPlaneError ? rewind : { gate, decision, rewind };
};

/** The durable workflow service on the control-plane database. */
export const makeDurableWorkflow = (db: ControlPlaneSqlite) => ({
  /** A run's signals, newest first (at most 200). */
  listSignalsForRun: (runId: string): Effect.Effect<ReadonlyArray<WorkflowSignal>, ControlPlaneError> =>
    attempt("all", () =>
      db
        .select()
        .from(workflowSignals)
        .where(eq(workflowSignals.run_id, runId))
        .orderBy(desc(workflowSignals.created_at), desc(sql`rowid`))
        .limit(200)
        .all(),
    ),

  /**
   * Send a durable signal to a run: fulfil the oldest matching waiter, or buffer it as delivered.
   * A human-approval signal is a reviewer's decision: it resolves the matching pending gate in the same
   * transaction. `wakeRun` re-queues a paused or
   * review-held run when no gate was resolved, and takes its pending review back. A request id the run already holds returns that
   * signal and writes nothing. `payload_too_large` when the payload exceeds the limit, or when the
   * send would buffer a new signal on a run already holding the maximum open (waiting or delivered).
   * `conflict`, storing nothing, when the run is finished, when no review waits for the decision,
   * or when the decision's run no longer waits for review (the gate is superseded); `bad_request` for a
   * payload that is no decision, for one that does not fit what the workflow waits for, and for a rewind to a step the run lacks.
   */
  sendSignal: (params: SendSignalParams): Effect.Effect<SendSignalResult, ControlPlaneError> =>
    Effect.gen(function* () {
      const signalName = params.signalName.trim();
      if (signalName.length === 0) {
        return yield* refuse("bad_request", "signalName is required");
      }
      const reserved = reservedNameError(signalName);
      if (reserved) return yield* reserved;
      const payloadJson = params.payloadJson?.trim() ? params.payloadJson.trim() : "{}";
      if (Option.isNone(decodeJson(payloadJson))) {
        return yield* refuse("bad_request", "payloadJson must be valid JSON");
      }
      const payloadBytes = new TextEncoder().encode(payloadJson).byteLength;
      if (payloadBytes > params.limits.signalPayloadMaxBytes) {
        return yield* refuse("payload_too_large", `Signal payload is ${payloadBytes} bytes; the limit is ${params.limits.signalPayloadMaxBytes}`);
      }
      const sender = params.sender?.trim() || "operator";
      const note = params.note?.trim() || null;
      const requestId = params.requestId?.trim() || null;

      return yield* inTransaction(db, (tx): SendSignalResult | ControlPlaneError => {
        const at = nowIso();
        const original = requestId
          ? tx
              .select()
              .from(workflowSignals)
              .where(and(eq(workflowSignals.run_id, params.runId), eq(workflowSignals.request_id, requestId)))
              .get()
          : undefined;
        if (original) {
          return {
            signal: original,
            matchedWaiter: false,
            resolvedApprovalId: original.approval_id,
            nextRunStatus: null,
            duplicate: true,
            events: [],
          };
        }
        const finished = finishedRunRefusal(tx, params.runId);
        if (finished) return finished;
        const waiting = oldestSignal(tx, params.runId, signalNameMatches(signalName), "waiting");
        if (!waiting && openSignalCount(tx, params.runId) >= params.limits.maxOpenSignalsPerRun) {
          return refuse("payload_too_large", `Run "${params.runId}" already holds ${params.limits.maxOpenSignalsPerRun} open signals`);
        }
        const answer = isHumanApprovalSignal(signalName)
          ? readDecision(tx, { runId: params.runId, signalName, payloadJson, sender, note, linkedApprovalId: waiting?.approval_id ?? null, at })
          : undefined;
        if (answer instanceof ControlPlaneError) return answer;
        const wait = openSignalWait(tx, params.runId, signalName);
        const why = wait && misfit(wait, payloadJson);
        if (why !== undefined) return refuse("bad_request", `The payload does not fit what run "${params.runId}" waits for at "${signalName}": ${why}`);
        // A deadline that has passed came before this signal, also when nothing has looked at the clock since. A decision
        // is taken as long as its review is open.
        const rung = answer ? [] : ringDueTimers(tx, at, params.runId).flat();

        const signal = deliverSignal(
          tx,
          waiting,
          { runId: params.runId, signalName, payloadJson, sender, note, stageId: params.stageId, requestId },
          at,
        );
        if (answer) {
          const { gate, decision, rewind } = answer;
          const { events, nextStatus } = applyApprovalDecision(tx, gate, decision, rewind, at);
          tx.update(workflowSignals).set({ approval_id: gate.id }).where(eq(workflowSignals.id, signal.id)).run();
          return {
            signal: { ...signal, approval_id: gate.id },
            matchedWaiter: waiting !== undefined,
            resolvedApprovalId: gate.id,
            nextRunStatus: nextStatus,
            duplicate: false,
            events,
          };
        }

        if (wait) {
          const answered = answerWithSignal(tx, wait, signal, at);
          return {
            signal: answered.signal,
            matchedWaiter: true,
            resolvedApprovalId: null,
            nextRunStatus: rung.length + answered.events.length > 0 ? "queued" : null,
            duplicate: false,
            events: [...rung, ...answered.events],
          };
        }

        const events =
          params.wakeRun === true
            ? wakeForAnswer(tx, { runId: params.runId, actor: sender, reason: "signal_received", at, from: ["paused", "waiting-human-review"] })
            : [];
        return {
          signal,
          matchedWaiter: waiting !== undefined,
          resolvedApprovalId: null,
          nextRunStatus: rung.length + events.length > 0 ? "queued" : null,
          duplicate: false,
          events: [...rung, ...events],
        };
      });
    }),

  /** Gates waiting for a reviewer, of one run or of all, oldest first. */
  listPendingApprovals: (runId?: string): Effect.Effect<ReadonlyArray<ApprovalGate>, ControlPlaneError> =>
    attempt("all", () =>
      db
        .select()
        .from(approvalGates)
        .where(and(eq(approvalGates.status, "pending"), runId === undefined ? undefined : eq(approvalGates.run_id, runId)))
        .orderBy(asc(approvalGates.created_at))
        .all(),
    ),

  /**
   * A reviewer's decision on a gate: resolves it, moves its run on, and delivers the decision to
   * the gate's approval waiter. `not_found` for an unknown gate, `conflict` when it is no longer
   * pending (already resolved, or superseded by a resume), and `conflict` when its run no longer
   * waits for review, which supersedes the gate.
   */
  resolveApprovalGate: (
    approvalId: string,
    input: ApprovalDecision,
  ): Effect.Effect<
    {
      readonly approvalId: string;
      readonly runId: string;
      readonly nextStatus: string;
      /** The run transition the decision recorded, to announce after commit. */
      readonly events: ReadonlyArray<FactoryEventEnvelope>;
    },
    ControlPlaneError
  > =>
    inTransaction(db, (tx) => {
      const at = nowIso();
      const gate = tx.select().from(approvalGates).where(eq(approvalGates.id, approvalId)).get();
      if (!gate) {
        return refuse("not_found", `Approval gate "${approvalId}" not found`);
      }
      if (gate.status !== "pending") {
        return refuse("conflict", `Approval gate "${approvalId}" is already resolved or superseded`);
      }
      const decision = withRewindTarget(tx, gate, input);
      const rewind = checkDecision(tx, gate, decision, at);
      if (rewind instanceof ControlPlaneError) return rewind;
      // The waiter takes the decision before the run moves: a run the decision ends times out
      // whatever it still waits on.
      tx.update(workflowSignals)
        .set({
          status: "delivered",
          payload_json: JSON.stringify({
            decision: decision.decision,
            reviewer: decision.reviewer,
            ...(decision.note ? { note: decision.note } : {}),
            ...(decision.rewindToStage ? { rewindToStage: decision.rewindToStage } : {}),
          }),
          sender: input.reviewer,
          ...(input.note !== undefined ? { note: input.note } : {}),
          delivered_at: at,
        })
        .where(and(eq(workflowSignals.approval_id, approvalId), eq(workflowSignals.status, "waiting")))
        .run();
      return { approvalId, runId: gate.run_id, ...applyApprovalDecision(tx, gate, decision, rewind, at) };
    }),

  /** A run's journal, oldest first. */
  listJournalForRun: (runId: string): Effect.Effect<ReadonlyArray<JournalEntry>, ControlPlaneError> =>
    attempt("all", () =>
      db
        .select()
        .from(workflowJournal)
        .where(eq(workflowJournal.run_id, runId))
        .orderBy(asc(workflowJournal.created_at))
        .all(),
    ),

  /** Every entry of a run's typed workflow, forgotten ones included, in the order they started. */
  listEntriesForRun: (runId: string): Effect.Effect<ReadonlyArray<RunEntry>, ControlPlaneError> =>
    attempt("all", () => listRunEntries(db, runId)),

  /**
   * Finish every timer that is due at `now`, whatever its run is doing, and re-queue the runs that were
   * put down for one.
   */
  wakeDueClocks: ({
    now,
  }: {
    readonly now: string;
  }): Effect.Effect<
    {
      readonly wokenCount: number;
      /** The wake of each run, to announce after commit. */
      readonly events: ReadonlyArray<FactoryEventEnvelope>;
    },
    ControlPlaneError
  > =>
    inTransaction(db, (tx) => {
      const woke = ringDueTimers(tx, now).filter((events) => events.length > 0);
      return { wokenCount: woke.length, events: woke.flat() };
    }),
});

export type DurableWorkflow = ReturnType<typeof makeDurableWorkflow>;
