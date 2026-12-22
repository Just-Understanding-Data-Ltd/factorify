/**
 * Approval gates: the durable place a run waits for a reviewer, and what a reviewer's decision does.
 * The approvals route and a human-approval signal both decide a gate through these functions. Every
 * one joins the caller's transaction.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { insertRunVerdictAnnotation } from "@tx-agent-kit/annotations";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { runAiPassed, runStatus, settleRunVerdict } from "./control-plane-runs";
import { DurableWorkflowError } from "./durable-workflow-error";
import { humanApprovalSignalName } from "./human-approval";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { entryBefore, entryWait, findEntry, finishEntry, liveEntries, type RunEntryRow } from "./run-entries";
import { forgetPlanned, planRunReset, type RunResetPlan } from "./run-reset";
import { transitionEvents } from "./run-state-machine";
import { approvalGates, workflowSignals } from "./schema";
import { supersedeApprovalGate, supersedePendingApprovals } from "./stale-run-work";

export type ApprovalGate = typeof approvalGates.$inferSelect;

const newId = (prefix: "sig" | "apr") => `${prefix}_${randomUUID().slice(0, 12)}`;

export interface ApprovalDecision {
  readonly decision: "approved" | "rejected" | "rewind";
  readonly reviewer: string;
  readonly note?: string | undefined;
  readonly rewindToStage?: string | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly criterionOverridesJson?: string | undefined;
}

/**
 * What an approval decision does to its run. An approved review is one more thing finished: the run
 * goes back to its queue for its workflow to carry on.
 */
export const approvalOutcome = (decision: ApprovalDecision["decision"]) =>
  decision === "approved"
    ? ({ nextStatus: "queued", humanVerdict: "good" } as const)
    : decision === "rejected"
      ? ({ nextStatus: "rejected", humanVerdict: "bad" } as const)
      : ({ nextStatus: "queued", humanVerdict: "rewind" } as const);

/** The review a run's workflow waits on at this gate. */
const reviewEntry = (db: ControlPlaneSqlite, gate: Pick<ApprovalGate, "run_id" | "gate_id">): RunEntryRow | undefined => {
  const row = findEntry(db, gate.run_id, gate.gate_id);
  return row?.kind === "review" ? row : undefined;
};

/** Save a decision as its review's outcome. A rewind saves none: the review is forgotten with the work it judged. */
const finishReview = (db: ControlPlaneSqlite, review: RunEntryRow, { decision, reviewer, note }: ApprovalDecision, at: string): void => {
  if (decision === "approved") {
    finishEntry(db, review, { outcome: { ok: true, value: { by: reviewer, ...(note ? { note } : {}), automatic: false } }, at });
  } else if (decision === "rejected") {
    finishEntry(db, review, { outcome: { ok: false, error: { signature: "rejected", message: note ?? `Rejected by ${reviewer}` } }, at });
  }
};

/**
 * Resolve a pending approval gate inside the caller's open transaction: mark the gate resolved,
 * move its run on, forget what `rewind` planned with the move, and record the human verdict next to
 * the AI's (the run's rubric score against its rubric's pass mark).
 */
export const applyApprovalDecision = (
  db: ControlPlaneSqlite,
  gate: Pick<ApprovalGate, "id" | "run_id" | "factory_id" | "gate_id">,
  input: ApprovalDecision,
  rewind: RunResetPlan | undefined,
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

  const { humanVerdict, nextStatus } = approvalOutcome(input.decision);
  const review = reviewEntry(db, gate);
  if (review) finishReview(db, review, input, at);
  const aiPassed = runAiPassed(db, gate.run_id);
  const cancelledChildren: Array<FactoryEventEnvelope> = [];
  const settled = settleRunVerdict(
    db,
    {
      id: gate.run_id,
      status: nextStatus,
      humanVerdict,
      currentStage: input.decision === "rewind" ? (input.rewindToStage ?? null) : null,
      reviewer: input.reviewer,
    },
    at,
    () => {
      // A workflow may hold several reviews open. Once one is decided the run moves on, and asks for the rest again.
      supersedePendingApprovals(db, gate.run_id, at);
      if (!rewind) return {};
      const { keys, events } = forgetPlanned(db, rewind, { actor: input.reviewer, at });
      cancelledChildren.push(...events);
      return keys.length > 0 ? { invalidatedJournalKeys: JSON.stringify(keys) } : {};
    },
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
  return { events: [...cancelledChildren, ...transitionEvents(settled)], nextStatus };
};

/** A rewind that names no step goes where the review says, else to the step before it. */
export const withRewindTarget = <D extends Pick<ApprovalDecision, "decision" | "rewindToStage">>(
  db: ControlPlaneSqlite,
  gate: Pick<ApprovalGate, "run_id" | "gate_id">,
  input: D,
): D => {
  if (input.decision !== "rewind" || input.rewindToStage !== undefined) return input;
  const review = reviewEntry(db, gate);
  if (!review) return input;
  const wait = entryWait(review);
  const target = (wait?.kind === "review" ? wait.rewindTo : undefined) ?? entryBefore(liveEntries(db, gate.run_id), review);
  return target === undefined ? input : { ...input, rewindToStage: target };
};

/**
 * Check a reviewer's decision on a pending gate before anything else is written, returning the plan
 * of a rewind that forgets finished work.
 * - A gate whose run is no longer waiting for review is superseded, timing out its waiter, and the
 *   decision is refused with conflict, leaving the run and its annotations as they are (INV-DUR-017).
 * - A rewind to a step is planned as a resume plans its reset (INV-DUR-018): a name that is not in the
 *   run's journal is bad_request; otherwise it forgets that step and what followed it. There must be a
 *   step to go back to, or the run would have nothing to do again.
 */
export const checkDecision = (
  db: ControlPlaneSqlite,
  gate: Pick<ApprovalGate, "id" | "run_id">,
  input: Pick<ApprovalDecision, "decision" | "rewindToStage">,
  at: string,
): RunResetPlan | undefined | DurableWorkflowError => {
  const status = runStatus(db, gate.run_id);
  if (status !== "waiting-human-review") {
    supersedeApprovalGate(db, gate.id, at);
    return new DurableWorkflowError({
      code: "conflict",
      message: `Run "${gate.run_id}" is ${status ?? "gone"}, not waiting for review: approval gate "${gate.id}" is superseded`,
    });
  }
  if (input.decision !== "rewind") return undefined;
  if (input.rewindToStage === undefined) {
    return new DurableWorkflowError({ code: "bad_request", message: `Run "${gate.run_id}" has no step before this review to go back to` });
  }
  const planned = planRunReset(db, { runId: gate.run_id, toStage: input.rewindToStage, invalidateDownstream: true });
  return planned.ok ? planned.plan : new DurableWorkflowError({ code: planned.code, message: planned.message });
};

export interface ReviewGate {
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

export interface OpenedGate {
  readonly approvalId: string;
  readonly deferredToken: string;
}

/**
 * Open a gate a reviewer decides, with the approval waiter ("human_approval:<gateId>") the decision
 * fulfils. The run must already be held. Joins the caller's transaction.
 */
export const openReviewGate = (db: ControlPlaneSqlite, gate: ReviewGate): OpenedGate => {
  const { runId, factoryId, gateId, reason, at } = gate;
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
  return { approvalId, deferredToken };
};
