/**
 * The durable workflow state of runs on the control-plane SQLite database: named signals, approval
 * gates and the activity journal.
 *
 * - A signal sent before anyone waits is buffered as `delivered` and consumed by the next await; an
 *   await before the signal registers a `waiting` row that the send fulfils.
 * - A human approval is a signal too ("human_approval" or "human_approval:<gateId>"): delivering one
 *   resolves the run's pending gate exactly as the approvals route does, through one function. A
 *   decision on a gate whose run no longer waits for review supersedes the gate and is refused.
 * - Signals of one name are consumed in send order, a repeated request id returns the first signal,
 *   and the payload size and open signals per run are bounded by the caller's configured limits.
 * - Names starting "__" are the control plane's own (a running run's `__cancel` request): a client
 *   may neither send nor await one.
 * - A finished run takes no more signals: a send to or an await on a run in a terminal status is a
 *   conflict, and the run's waiting signals timed out when it finished (`transitionRun`).
 * - Awaiting consumes a signal, so only the worker holding the run's lease for its current attempt
 *   may await; any other caller is refused before any signal is read or written.
 * - The journal memoises completed activities by idempotency key (the first completed result wins),
 *   holds a resumed stage's override input, and wakes sleeping runs whose durable clock is due.
 *   Invalidated results and retired clocks stay in the journal; only retention deletes rows.
 *
 * Writes to factory_runs and annotations go through their domains' interim functions, inside the
 * same BEGIN IMMEDIATE transaction.
 */
import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, isNotNull, like, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { Data, Effect, Schema } from "effect";
import { insertRunVerdictAnnotation } from "@tx-agent-kit/annotations";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import {
  holdRunForReview,
  markRunPassed,
  runAiPassed,
  runStatus,
  settleRunVerdict,
  wakeHeldRun,
  wakeSleepingRun,
} from "./control-plane-runs";
import {
  HUMAN_APPROVAL_SIGNAL,
  humanApprovalSignalName,
  isHumanApprovalSignal,
  parseHumanApprovalSignalPayload,
} from "./human-approval";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { holdsRunLease } from "./run-attempts";
import { planRunReset } from "./run-reset";
import { isPlannedRun, reviewRewindTarget } from "./run-version-pin";
import { neighbourStages, recordStageDone } from "./stage-progress";
import { TERMINAL_RUN_STATUSES, transitionEvents } from "./run-state-machine";
import { approvalGates, workflowJournal, workflowSignals } from "./schema.control-plane";
import { forgetStageResults, supersedeApprovalGate } from "./stale-run-work";

export type WorkflowSignal = typeof workflowSignals.$inferSelect;
export type ApprovalGate = typeof approvalGates.$inferSelect;
export type JournalEntry = typeof workflowJournal.$inferSelect;

export class DurableWorkflowError extends Data.TaggedError("DurableWorkflowError")<{
  readonly code: "bad_request" | "not_found" | "conflict" | "payload_too_large" | "db_error";
  readonly message: string;
}> {}

export interface ApprovalDecision {
  readonly decision: "approved" | "rejected" | "rewind";
  readonly reviewer: string;
  readonly note?: string | undefined;
  readonly rewindToStage?: string | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly criterionOverridesJson?: string | undefined;
}

/** What an approval decision does to its run. */
export const approvalOutcome = (decision: ApprovalDecision["decision"]) =>
  decision === "approved"
    ? ({ nextStatus: "passed", humanVerdict: "good" } as const)
    : decision === "rejected"
      ? ({ nextStatus: "rejected", humanVerdict: "bad" } as const)
      : ({ nextStatus: "queued", humanVerdict: "rewind" } as const);

/** How a factory's gate rule judged the run's metrics; anything but an auto-approval waits for a reviewer. */
export interface GateVerdict {
  readonly action: "auto_approved" | "needs_human_approve" | "rejected" | "rewind";
  readonly reason: string;
}

export type GateEntry =
  | { readonly status: "approved"; readonly modeApplied: "auto_approve"; readonly reason: string }
  | { readonly status: "suspended"; readonly approvalId: string; readonly deferredToken: string; readonly reason: string };

/** How much signal state one run may hold (config [runs]). */
export interface SignalLimits {
  /** Waiting and delivered signals a run may hold before a send that would add one is refused. */
  readonly maxOpenSignalsPerRun: number;
  /** The largest payload a send may carry, in UTF-8 bytes. */
  readonly signalPayloadMaxBytes: number;
}

/** Signal names with this prefix belong to the control plane (a cancel request); clients may not send or await them. */
export const RESERVED_SIGNAL_PREFIX = "__";

const reservedNameError = (signalName: string): DurableWorkflowError | undefined =>
  signalName.trim().startsWith(RESERVED_SIGNAL_PREFIX)
    ? new DurableWorkflowError({
        code: "bad_request",
        message: `Signal "${signalName.trim()}" uses the reserved prefix "${RESERVED_SIGNAL_PREFIX}"`,
      })
    : undefined;

export interface SendSignalParams {
  readonly runId: string;
  readonly signalName: string;
  readonly payloadJson?: string;
  readonly sender?: string;
  readonly note?: string;
  readonly stageId?: string;
  readonly wakeRun?: boolean;
  /** The sender's id for this send: a repeat with the same id on the same run returns the first signal. */
  readonly requestId?: string;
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

export interface AwaitSignalResult {
  readonly status: "resolved" | "waiting";
  readonly signal: WorkflowSignal;
}

const IMMEDIATE = { behavior: "immediate" } as const;

const nowIso = () => new Date().toISOString();

const newId = (prefix: "sig" | "apr" | "wfj") => `${prefix}_${randomUUID().slice(0, 12)}`;

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, DurableWorkflowError> =>
  Effect.try({
    try: body,
    catch: (err) => new DurableWorkflowError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/**
 * Fail with the refusal a transaction returned instead of throwing it, so the transaction still
 * commits what it wrote before refusing.
 */
const failOnRefusal = <A>(result: A | DurableWorkflowError): Effect.Effect<A, DurableWorkflowError> =>
  result instanceof DurableWorkflowError ? Effect.fail(result) : Effect.succeed(result);

/** A conflict when the run is in a terminal status: a finished run takes no more signals (INV-DUR-011). */
const finishedRunRefusal = (
  db: ControlPlaneSqlite,
  runId: string,
  action: "sent to" | "awaited on",
): DurableWorkflowError | undefined => {
  const status = runStatus(db, runId);
  return TERMINAL_RUN_STATUSES.some((terminal) => terminal === status)
    ? new DurableWorkflowError({ code: "conflict", message: `Run "${runId}" is ${status}: no signal can be ${action} it` })
    : undefined;
};

/** Who awaits: the worker and the attempt it claimed. */
export interface SignalAwaiter {
  readonly workerId: string;
  readonly attempt: number;
}

/**
 * A conflict unless `awaiter` holds the run's lease for its current attempt (INV-DUR-014). A
 * finished run is named as such (INV-DUR-011).
 */
const awaitRefusal = (
  db: ControlPlaneSqlite,
  runId: string,
  awaiter: SignalAwaiter,
  at: string,
): DurableWorkflowError | undefined =>
  holdsRunLease(db, { runId, ...awaiter, at })
    ? undefined
    : (finishedRunRefusal(db, runId, "awaited on") ??
      new DurableWorkflowError({
        code: "conflict",
        message: `Worker "${awaiter.workerId}" does not hold run "${runId}" for attempt ${awaiter.attempt}`,
      }));

/** Why a run cannot enter an approval gate: only a running run reaches one (INV-DUR-016). */
const gateEntryRefusal = (runId: string, currentStatus: string | null): DurableWorkflowError =>
  currentStatus === null
    ? new DurableWorkflowError({ code: "not_found", message: `Run "${runId}" not found` })
    : new DurableWorkflowError({
        code: "conflict",
        message: `Run "${runId}" is ${currentStatus}: only a running run can enter an approval gate`,
      });

/** A plain "human_approval" signal answers any gate's waiter; every other name matches only itself. */
const signalNameMatches = (signalName: string): SQL | undefined =>
  signalName === HUMAN_APPROVAL_SIGNAL
    ? or(eq(workflowSignals.signal_name, signalName), like(workflowSignals.signal_name, `${HUMAN_APPROVAL_SIGNAL}:%`))
    : eq(workflowSignals.signal_name, signalName);

const oldestSignal = (
  db: ControlPlaneSqlite,
  runId: string,
  name: SQL | undefined,
  status: WorkflowSignal["status"],
): WorkflowSignal | undefined =>
  db
    .select()
    .from(workflowSignals)
    .where(and(eq(workflowSignals.run_id, runId), name, eq(workflowSignals.status, status)))
    .orderBy(asc(workflowSignals.created_at), asc(sql`rowid`))
    .limit(1)
    .get();

/** Signals a run holds that are not yet consumed or timed out. */
const openSignalCount = (db: ControlPlaneSqlite, runId: string): number =>
  db
    .select({ n: count() })
    .from(workflowSignals)
    .where(and(eq(workflowSignals.run_id, runId), inArray(workflowSignals.status, ["waiting", "delivered"])))
    .get()?.n ?? 0;

/**
 * Resolve a pending approval gate inside the caller's open transaction: mark the gate resolved,
 * move its run on, forget the journal results of `forgetStages` with the move (a rewind's target
 * and later stages), and record the human verdict next to the AI's (the run's rubric score against
 * its rubric's pass mark).
 */
const applyApprovalDecision = (
  db: ControlPlaneSqlite,
  gate: Pick<ApprovalGate, "id" | "run_id" | "factory_id" | "gate_id">,
  input: ApprovalDecision,
  forgetStages: ReadonlyArray<string>,
  at: string,
): { readonly events: ReadonlyArray<FactoryEventEnvelope>; readonly nextStatus: string } => {
  db.update(approvalGates)
    .set({
      status: "resolved",
      decision: input.decision,
      reviewer: input.reviewer,
      note: input.note ?? null,
      rewind_to_stage: input.rewindToStage ?? null,
      resolved_at: at,
    })
    .where(eq(approvalGates.id, gate.id))
    .run();

  // An approved review of a planned run is one more finished stage: the run goes back to its queue
  // for the stages after it, or, after the last one, for a worker to publish and complete it.
  const { humanVerdict, nextStatus: verdictStatus } = approvalOutcome(input.decision);
  const around = neighbourStages(db, gate.run_id, gate.gate_id);
  const continues = input.decision === "approved" && around !== undefined && isPlannedRun(around.manifestJson);
  const nextStatus = continues ? "queued" : verdictStatus;
  if (continues) {
    recordStageDone(db, {
      runId: gate.run_id,
      stageId: gate.gate_id,
      resultJson: JSON.stringify({ stageId: gate.gate_id, output: input.note ?? "Approved" }),
      at,
    });
  }
  const aiPassed = runAiPassed(db, gate.run_id);
  const settled = settleRunVerdict(
    db,
    {
      id: gate.run_id,
      status: nextStatus,
      humanVerdict,
      currentStage: input.decision === "rewind" ? (input.rewindToStage ?? null) : continues ? (around.next ?? null) : null,
      reviewer: input.reviewer,
    },
    at,
    forgetStages.length > 0
      ? () => ({ invalidatedJournalKeys: JSON.stringify(forgetStageResults(db, gate.run_id, forgetStages, at)) })
      : undefined,
  );
  insertRunVerdictAnnotation(db, {
    runId: gate.run_id,
    factoryId: gate.factory_id,
    verdict: humanVerdict,
    reviewer: input.reviewer,
    note: input.note ?? null,
    tags: input.tags ?? [],
    criterionOverridesJson: input.criterionOverridesJson ?? "{}",
    aiPassed,
    createdAt: at,
  });
  return { events: transitionEvents(settled), nextStatus };
};

/** A planned run's rewind that names no stage goes where the review stage says, else to the stage before it. */
const withRewindTarget = <D extends Pick<ApprovalDecision, "decision" | "rewindToStage">>(
  db: ControlPlaneSqlite,
  gate: Pick<ApprovalGate, "run_id" | "gate_id">,
  input: D,
): D => {
  if (input.decision !== "rewind" || input.rewindToStage !== undefined) return input;
  const around = neighbourStages(db, gate.run_id, gate.gate_id);
  if (!around || !isPlannedRun(around.manifestJson)) return input;
  const target = reviewRewindTarget(around.manifestJson, gate.gate_id) ?? around.previous;
  return target === undefined ? input : { ...input, rewindToStage: target };
};

/**
 * Check a reviewer's decision on a pending gate before anything else is written, returning the
 * stages whose journal results it forgets.
 * - A gate whose run is no longer waiting for review is superseded, timing out its waiter, and the
 *   decision is refused with conflict, leaving the run and its annotations as they are (INV-DUR-017).
 * - A rewind to a stage is planned as a resume plans its reset (INV-DUR-018): a stage outside the
 *   run's pinned stage list is bad_request; otherwise it forgets that stage and every later one. A
 *   rewind naming no stage keeps the run's stage and forgets nothing.
 */
const checkDecision = (
  db: ControlPlaneSqlite,
  gate: Pick<ApprovalGate, "id" | "run_id">,
  input: Pick<ApprovalDecision, "decision" | "rewindToStage">,
  at: string,
): ReadonlyArray<string> | DurableWorkflowError => {
  const status = runStatus(db, gate.run_id);
  if (status !== "waiting-human-review") {
    supersedeApprovalGate(db, gate.id, at);
    return new DurableWorkflowError({
      code: "conflict",
      message: `Run "${gate.run_id}" is ${status ?? "gone"}, not waiting for review: approval gate "${gate.id}" is superseded`,
    });
  }
  if (input.decision !== "rewind" || input.rewindToStage === undefined) return [];
  const planned = planRunReset(db, { runId: gate.run_id, toStage: input.rewindToStage, invalidateDownstream: true });
  return planned.ok
    ? planned.plan.invalidateStages
    : new DurableWorkflowError({ code: planned.code, message: planned.message });
};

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
  if (waiting) {
    const delivered: WorkflowSignal = {
      ...waiting,
      status: "delivered",
      payload_json: params.payloadJson,
      sender: params.sender,
      note: params.note ?? waiting.note,
      stage_id: params.stageId ?? waiting.stage_id,
      delivered_at: at,
      request_id: params.requestId,
    };
    db.update(workflowSignals)
      .set({
        status: delivered.status,
        payload_json: delivered.payload_json,
        sender: delivered.sender,
        note: delivered.note,
        stage_id: delivered.stage_id,
        delivered_at: at,
        request_id: delivered.request_id,
      })
      .where(eq(workflowSignals.id, waiting.id))
      .run();
    return delivered;
  }
  const id = newId("sig");
  const buffered: WorkflowSignal = {
    id,
    run_id: params.runId,
    stage_id: params.stageId ?? null,
    signal_name: params.signalName,
    deferred_token: `signal:${params.runId}:${params.signalName}:${id}`,
    status: "delivered",
    payload_json: params.payloadJson,
    sender: params.sender,
    note: params.note,
    approval_id: null,
    created_at: at,
    delivered_at: at,
    consumed_at: null,
    request_id: params.requestId,
  };
  db.insert(workflowSignals).values(buffered).run();
  return buffered;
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

/** Record the input a resumed stage uses instead of its usual one: one override per run and stage, the latest wins. */
export const recordStageOverride = (
  db: ControlPlaneSqlite,
  override: { readonly runId: string; readonly stageId: string; readonly inputJson: string },
  at: string,
): void => {
  db.insert(workflowJournal)
    .values({
      id: newId("wfj"),
      run_id: override.runId,
      activity_name: override.stageId,
      idempotency_key: `${override.runId}:${override.stageId}:override`,
      status: "override-input",
      result_json: override.inputJson,
      created_at: at,
      updated_at: at,
    })
    .onConflictDoUpdate({
      target: workflowJournal.idempotency_key,
      set: { result_json: override.inputJson, updated_at: at },
    })
    .run();
};

interface ReviewGate {
  readonly runId: string;
  readonly factoryId: string;
  readonly gateId: string;
  readonly reason: string;
  readonly at: string;
}

/** Record a gate that approved itself. Joins the caller's transaction. */
export const recordAutoApproval = (db: ControlPlaneSqlite, { runId, factoryId, gateId, reason, at }: ReviewGate): void => {
  const id = newId("apr");
  db.insert(approvalGates)
    .values({
      id,
      run_id: runId,
      factory_id: factoryId,
      gate_id: gateId,
      mode: "auto_approve",
      status: "resolved",
      deferred_token: `deferred:${runId}:${gateId}:${id}`,
      decision: "approved",
      reviewer: "system:auto_approve",
      note: reason,
      created_at: at,
      resolved_at: at,
    })
    .run();
};

/**
 * Hold a running run at a review: off its worker, with a pending gate and the approval waiter
 * ("human_approval:<gateId>") a reviewer's decision fulfils. Joins the caller's transaction.
 */
export const suspendForReview = (
  db: ControlPlaneSqlite,
  gate: ReviewGate,
):
  | { readonly ok: true; readonly entry: GateEntry & { readonly status: "suspended" }; readonly events: ReadonlyArray<FactoryEventEnvelope> }
  | { readonly ok: false; readonly currentStatus: string | null } => {
  const { runId, factoryId, gateId, reason, at } = gate;
  const held = holdRunForReview(db, runId, gateId, at);
  if (!held.ok) return held;
  // A run woken while it was held comes back to its review with a new gate; the old one is spent.
  const spent = db
    .select({ id: approvalGates.id })
    .from(approvalGates)
    .where(and(eq(approvalGates.run_id, runId), eq(approvalGates.gate_id, gateId), eq(approvalGates.status, "pending")))
    .all();
  for (const { id } of spent) supersedeApprovalGate(db, id, at);
  const approvalId = newId("apr");
  const deferredToken = `deferred:${runId}:${gateId}:${approvalId}`;
  db.insert(approvalGates)
    .values({
      id: approvalId,
      run_id: runId,
      factory_id: factoryId,
      gate_id: gateId,
      mode: "needs_human_approve",
      status: "pending",
      deferred_token: deferredToken,
      created_at: at,
    })
    .run();
  db.insert(workflowSignals)
    .values({
      id: newId("sig"),
      run_id: runId,
      stage_id: gateId,
      signal_name: humanApprovalSignalName(gateId),
      deferred_token: deferredToken,
      status: "waiting",
      payload_json: "{}",
      sender: "workflow",
      note: reason,
      approval_id: approvalId,
      created_at: at,
    })
    .run();
  return { ok: true, entry: { status: "suspended", approvalId, deferredToken, reason }, events: transitionEvents(held) };
};

/** The durable workflow service on the control-plane database. */
export const makeDurableWorkflow = (db: ControlPlaneSqlite) => ({
  /** A run's signals, newest first (at most 200). */
  listSignalsForRun: (runId: string): Effect.Effect<ReadonlyArray<WorkflowSignal>, DurableWorkflowError> =>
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
   * Durable await for a named signal on a run, by the worker holding its lease for the current
   * attempt (anyone else is a conflict that consumes nothing). A delivered signal that arrived
   * before the await is consumed and returned at once; otherwise the run's waiter for that name is
   * returned, registered first if there is none.
   */
  awaitSignal: (params: {
    readonly runId: string;
    readonly signalName: string;
    readonly stageId?: string;
    readonly awaiter: SignalAwaiter;
  }): Effect.Effect<AwaitSignalResult, DurableWorkflowError> => {
    const reserved = reservedNameError(params.signalName);
    if (reserved) return Effect.fail(reserved);
    return attempt("tx", () =>
      db.transaction((tx): AwaitSignalResult | DurableWorkflowError => {
        const at = nowIso();
        const refused = awaitRefusal(tx, params.runId, params.awaiter, at);
        if (refused) return refused;
        const name = params.signalName.trim();
        const delivered = oldestSignal(tx, params.runId, signalNameMatches(name), "delivered");
        if (delivered) {
          tx.update(workflowSignals)
            .set({ status: "consumed", consumed_at: at })
            .where(eq(workflowSignals.id, delivered.id))
            .run();
          return { status: "resolved", signal: { ...delivered, status: "consumed", consumed_at: at } };
        }

        const waiting = oldestSignal(tx, params.runId, eq(workflowSignals.signal_name, name), "waiting");
        if (waiting) return { status: "waiting", signal: waiting };

        const id = newId("sig");
        const waiter: WorkflowSignal = {
          id,
          run_id: params.runId,
          stage_id: params.stageId ?? null,
          signal_name: name,
          deferred_token: `signal:${params.runId}:${name}:${id}`,
          status: "waiting",
          payload_json: "{}",
          sender: "workflow",
          note: null,
          approval_id: null,
          created_at: at,
          delivered_at: null,
          consumed_at: null,
          request_id: null,
        };
        tx.insert(workflowSignals).values(waiter).run();
        return { status: "waiting", signal: waiter };
      }, IMMEDIATE),
    ).pipe(Effect.flatMap(failOnRefusal));
  },

  /**
   * Send a durable signal to a run: fulfil the oldest matching waiter, or buffer it as delivered.
   * A human-approval signal (or one answering an approval waiter) with a valid decision resolves
   * the matching pending gate in the same transaction. `wakeRun` re-queues a paused or
   * review-held run when no gate was resolved. A request id the run already holds returns that
   * signal and writes nothing. `payload_too_large` when the payload exceeds the limit, or when the
   * send would buffer a new signal on a run already holding the maximum open (waiting or delivered).
   * `conflict`, storing nothing, when the run is finished, or when the decision's run no longer
   * waits for review (the gate is superseded); `bad_request` for a rewind to a stage the run lacks.
   */
  sendSignal: (params: SendSignalParams): Effect.Effect<SendSignalResult, DurableWorkflowError> =>
    Effect.gen(function* () {
      const signalName = params.signalName.trim();
      if (signalName.length === 0) {
        return yield* new DurableWorkflowError({ code: "bad_request", message: "signalName is required" });
      }
      const reserved = reservedNameError(signalName);
      if (reserved) return yield* reserved;
      const payloadJson = params.payloadJson?.trim() ? params.payloadJson.trim() : "{}";
      yield* Effect.try({
        try: () => {
          JSON.parse(payloadJson);
        },
        catch: () => new DurableWorkflowError({ code: "bad_request", message: "payloadJson must be valid JSON" }),
      });
      const payloadBytes = new TextEncoder().encode(payloadJson).byteLength;
      if (payloadBytes > params.limits.signalPayloadMaxBytes) {
        return yield* new DurableWorkflowError({
          code: "payload_too_large",
          message: `Signal payload is ${payloadBytes} bytes; the limit is ${params.limits.signalPayloadMaxBytes}`,
        });
      }
      const sender = params.sender?.trim() || "operator";
      const note = params.note?.trim() || null;
      const requestId = params.requestId?.trim() || null;

      return yield* attempt("tx", () =>
        db.transaction((tx): SendSignalResult | DurableWorkflowError => {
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
          const finished = finishedRunRefusal(tx, params.runId, "sent to");
          if (finished) return finished;
          const waiting = oldestSignal(tx, params.runId, signalNameMatches(signalName), "waiting");
          if (!waiting && openSignalCount(tx, params.runId) >= params.limits.maxOpenSignalsPerRun) {
            return new DurableWorkflowError({
              code: "payload_too_large",
              message: `Run "${params.runId}" already holds ${params.limits.maxOpenSignalsPerRun} open signals`,
            });
          }
          const linkedApprovalId = waiting?.approval_id ?? null;
          const given =
            isHumanApprovalSignal(signalName) || linkedApprovalId !== null
              ? parseHumanApprovalSignalPayload(payloadJson, sender, note ?? undefined)
              : null;
          const gate = given ? pendingGateForSignal(tx, params.runId, signalName, linkedApprovalId) : undefined;
          const decision = given && gate ? withRewindTarget(tx, gate, given) : given;
          const forgetStages = decision && gate ? checkDecision(tx, gate, decision, at) : [];
          if (forgetStages instanceof DurableWorkflowError) return forgetStages;

          const signal = deliverSignal(
            tx,
            waiting,
            { runId: params.runId, signalName, payloadJson, sender, note, stageId: params.stageId, requestId },
            at,
          );
          if (decision && gate) {
            const { events, nextStatus } = applyApprovalDecision(tx, gate, decision, forgetStages, at);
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

          const woke = params.wakeRun === true ? wakeHeldRun(tx, params.runId, at) : undefined;
          return {
            signal,
            matchedWaiter: waiting !== undefined,
            resolvedApprovalId: null,
            nextRunStatus: woke?.ok === true ? "queued" : null,
            duplicate: false,
            events: woke === undefined ? [] : transitionEvents(woke),
          };
        }, IMMEDIATE),
      ).pipe(Effect.flatMap(failOnRefusal));
    }),

  /**
   * Enter a running run's approval gate. An auto-approval resolves the gate and passes the run at
   * once; any other verdict suspends the run for a reviewer, with a pending gate and an approval
   * waiter ("human_approval:<gateId>") that a reviewer's signal or the approvals route resolves.
   * A run in any other status is a conflict (a missing one not_found) that creates nothing.
   */
  enterApprovalGate: (params: {
    readonly runId: string;
    readonly factoryId: string;
    readonly gateId: string;
    readonly verdict: GateVerdict;
  }): Effect.Effect<GateEntry, DurableWorkflowError> => {
    const at = nowIso();
    const { runId, factoryId, gateId, verdict } = params;
    if (verdict.action === "auto_approved") {
      return attempt("tx", () =>
        db.transaction((tx): GateEntry | DurableWorkflowError => {
          const passed = markRunPassed(tx, runId, at);
          if (!passed.ok) return gateEntryRefusal(runId, passed.currentStatus);
          recordAutoApproval(tx, { runId, factoryId, gateId, reason: verdict.reason, at });
          return { status: "approved", modeApplied: "auto_approve", reason: verdict.reason };
        }, IMMEDIATE),
      ).pipe(Effect.flatMap(failOnRefusal));
    }

    return attempt("tx", () =>
      db.transaction((tx): GateEntry | DurableWorkflowError => {
        const held = suspendForReview(tx, { runId, factoryId, gateId, reason: verdict.reason, at });
        return held.ok ? held.entry : gateEntryRefusal(runId, held.currentStatus);
      }, IMMEDIATE),
    ).pipe(Effect.flatMap(failOnRefusal));
  },

  /** Gates waiting for a reviewer, oldest first. */
  listPendingApprovals: (): Effect.Effect<ReadonlyArray<ApprovalGate>, DurableWorkflowError> =>
    attempt("all", () =>
      db
        .select()
        .from(approvalGates)
        .where(eq(approvalGates.status, "pending"))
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
    DurableWorkflowError
  > =>
    attempt("tx", () =>
      db.transaction((tx) => {
        const at = nowIso();
        const gate = tx.select().from(approvalGates).where(eq(approvalGates.id, approvalId)).get();
        if (!gate) {
          return new DurableWorkflowError({ code: "not_found", message: `Approval gate "${approvalId}" not found` });
        }
        if (gate.status !== "pending") {
          return new DurableWorkflowError({
            code: "conflict",
            message: `Approval gate "${approvalId}" is already resolved or superseded`,
          });
        }
        const decision = withRewindTarget(tx, gate, input);
        const forgetStages = checkDecision(tx, gate, decision, at);
        if (forgetStages instanceof DurableWorkflowError) return forgetStages;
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
        return { approvalId, runId: gate.run_id, ...applyApprovalDecision(tx, gate, decision, forgetStages, at) };
      }, IMMEDIATE),
    ).pipe(Effect.flatMap(failOnRefusal)),

  /**
   * Run an activity at most once per idempotency key. A completed result in the journal is decoded
   * with `result` and replayed without executing again (a crash after paid work does not pay twice);
   * otherwise `execute` runs and its encoded result is journalled. The first completed result wins:
   * when another execution of the key completed meanwhile, its stored result is kept and returned.
   */
  runDurableActivity: <A, I, E>(params: {
    readonly runId: string;
    readonly activityName: string;
    readonly idempotencyKey: string;
    readonly result: Schema.Codec<A, I>;
    readonly execute: Effect.Effect<A, E>;
  }): Effect.Effect<{ readonly value: A; readonly replayed: boolean }, E | DurableWorkflowError> =>
    Effect.gen(function* () {
      const resultJson = Schema.fromJsonString(params.result);
      const replay = (stored: string | null) =>
        Schema.decodeUnknownEffect(resultJson)(stored).pipe(
          Effect.map((value) => ({ value, replayed: true })),
          Effect.mapError(
            (issue) =>
              new DurableWorkflowError({
                code: "db_error",
                message: `Journal entry "${params.idempotencyKey}" does not hold a valid result: ${issue.message}`,
              }),
          ),
        );
      const existing = yield* attempt("get", () =>
        db.select().from(workflowJournal).where(eq(workflowJournal.idempotency_key, params.idempotencyKey)).get(),
      );
      if (existing && existing.status === "completed" && existing.result_json !== null) {
        return yield* replay(existing.result_json);
      }

      const value = yield* params.execute;
      const encoded = yield* Schema.encodeEffect(resultJson)(value).pipe(
        Effect.mapError(
          (issue) =>
            new DurableWorkflowError({
              code: "bad_request",
              message: `Activity "${params.activityName}" returned a result its schema cannot encode: ${issue.message}`,
            }),
        ),
      );
      const at = nowIso();
      // undefined when this execution's result was journalled, else the result that completed first.
      const earlier = yield* attempt("tx", () =>
        db.transaction((tx): string | null | undefined => {
          const written = tx
            .insert(workflowJournal)
            .values({
              id: newId("wfj"),
              run_id: params.runId,
              activity_name: params.activityName,
              idempotency_key: params.idempotencyKey,
              status: "completed",
              result_json: encoded,
              created_at: at,
              updated_at: at,
            })
            .onConflictDoUpdate({
              target: workflowJournal.idempotency_key,
              set: { status: "completed", result_json: encoded, updated_at: at },
              setWhere: ne(workflowJournal.status, "completed"),
            })
            .run();
          if (Number(written.changes) > 0) return undefined;
          return (
            tx
              .select({ result_json: workflowJournal.result_json })
              .from(workflowJournal)
              .where(eq(workflowJournal.idempotency_key, params.idempotencyKey))
              .get()?.result_json ?? null
          );
        }, IMMEDIATE),
      );
      return earlier === undefined ? { value, replayed: false } : yield* replay(earlier);
    }),

  /** A run's journal, oldest first. */
  listJournalForRun: (runId: string): Effect.Effect<ReadonlyArray<JournalEntry>, DurableWorkflowError> =>
    attempt("all", () =>
      db
        .select()
        .from(workflowJournal)
        .where(eq(workflowJournal.run_id, runId))
        .orderBy(asc(workflowJournal.created_at))
        .all(),
    ),

  /**
   * Re-queue every sleeping run whose durable clock is due at `now`, marking each clock woken. A due
   * clock whose run is no longer sleeping is marked retired, so later sweeps do not scan it again.
   */
  wakeDueClocks: ({
    now,
  }: {
    readonly now: string;
  }): Effect.Effect<
    {
      readonly wokenCount: number;
      readonly retiredCount: number;
      /** The wake of each run, to announce after commit. */
      readonly events: ReadonlyArray<FactoryEventEnvelope>;
    },
    DurableWorkflowError
  > =>
    attempt("tx", () =>
      db.transaction((tx) => {
        const due = tx
          .select({ id: workflowJournal.id, run_id: workflowJournal.run_id })
          .from(workflowJournal)
          .where(
            and(
              eq(workflowJournal.status, "sleeping"),
              isNotNull(workflowJournal.wake_at),
              lte(workflowJournal.wake_at, now),
            ),
          )
          .all();
        let wokenCount = 0;
        const events: Array<FactoryEventEnvelope> = [];
        for (const clock of due) {
          const woke = wakeSleepingRun(tx, clock.run_id, now);
          tx.update(workflowJournal)
            .set({ status: woke.ok ? "woken" : "retired", updated_at: now })
            .where(eq(workflowJournal.id, clock.id))
            .run();
          if (woke.ok) wokenCount += 1;
          events.push(...transitionEvents(woke));
        }
        return { wokenCount, retiredCount: due.length - wokenCount, events };
      }, IMMEDIATE),
    ),
});

export type DurableWorkflow = ReturnType<typeof makeDurableWorkflow>;
