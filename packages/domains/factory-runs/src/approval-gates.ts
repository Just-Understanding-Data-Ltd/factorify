/**
 * Approval gates: the durable place a run waits for a reviewer, and what a reviewer's decision does.
 * The approvals route and a human-approval signal both decide a gate through these functions. Every
 * one joins the caller's transaction.
 */
import { eq } from "drizzle-orm";
import { filledIn, insertAnnotation } from "@domains/annotations";
import { type ControlPlaneError, type ControlPlaneSqlite, newId, refuse } from "@factorify/runtime";
import { runAiPassed, runStatus } from "./control-plane-runs";
import { humanApprovalSignalName } from "./human-approval";
import type { FactoryEventEnvelope } from "./instrumentation-schema";
import { entryBefore, entryWait, findEntry, finishEntry, liveEntries, placeToGoBack, type PlacedEntry, type RunEntryRow } from "./run-entries";
import type { ApprovalDecision } from "./run-requests";
import { forgetPlanned, planRunReset, type RunResetPlan } from "./run-reset";
import { countRejection } from "./run-reward";
import { insertSignal, supersedeApprovalGate, supersedePendingApprovals } from "./run-scope";
import { CLEAR_RUN_LEASE, transitionEvents, transitionRun } from "./run-state-machine";
import { approvalGates } from "./schema";

export type ApprovalGate = typeof approvalGates.$inferSelect;

/**
 * What an approval decision does to its run. An approved review is one more thing finished: the run
 * goes back to its queue for its workflow to carry on. A rejected one has ended, and earned its arm nothing.
 */
const OUTCOMES = {
  approved: { nextStatus: "queued", humanVerdict: "good" },
  rejected: { nextStatus: "rejected", humanVerdict: "bad" },
  rewind: { nextStatus: "queued", humanVerdict: "rewind" },
} as const satisfies { readonly [Decision in ApprovalDecision["decision"]]: object };

/** The review a run's workflow waits on at this gate. */
const reviewEntry = (db: ControlPlaneSqlite, gate: Pick<ApprovalGate, "run_id" | "gate_id">): RunEntryRow | undefined => {
  const row = findEntry(db, gate.run_id, gate.gate_id);
  return row?.kind === "review" ? row : undefined;
};

/** Save a decision as its review's outcome. A rewind saves none: the review is forgotten with the work it judged. */
const finishReview = (db: ControlPlaneSqlite, review: RunEntryRow, { decision, reviewer, note, ...more }: ApprovalDecision, at: string): void => {
  if (decision === "approved") {
    finishEntry(db, review, { outcome: { ok: true, value: { by: reviewer, ...(note ? { note } : {}), ...filledIn(more), automatic: false } }, at });
  } else if (decision === "rejected") {
    finishEntry(db, review, { outcome: { ok: false, error: { signature: "rejected", message: note ?? `Rejected by ${reviewer}` } }, at });
  }
};

/**
 * Resolve a pending approval gate inside the caller's open transaction: mark the gate resolved,
 * move its run on, forget what `rewind` planned with the move, count a rejection for the run's arm (INV-WF-041), and
 * keep what the reviewer said next to the AI's verdict (the run's rubric score against its pass mark).
 */
export const applyApprovalDecision = (
  db: ControlPlaneSqlite,
  gate: Pick<ApprovalGate, "id" | "run_id" | "factory_id" | "gate_id">,
  input: ApprovalDecision,
  rewind: RunResetPlan | undefined,
  at: string,
): { readonly events: ReadonlyArray<FactoryEventEnvelope>; readonly nextStatus: string } => {
  const { humanVerdict, nextStatus } = OUTCOMES[input.decision];
  const { reviewer, note, tags, data, attachments } = input;
  const annotationId = insertAnnotation(db, {
    runId: gate.run_id,
    factoryId: gate.factory_id,
    review: gate.gate_id,
    verdict: humanVerdict,
    reviewer,
    note,
    tags,
    data,
    attachments,
    aiPassed: runAiPassed(db, gate.run_id),
    createdAt: at,
  });
  db.update(approvalGates)
    .set({
      status: "resolved",
      decision: input.decision,
      reviewer,
      note: note ?? null,
      rewind_to_stage: input.rewindToStage ?? null,
      annotation_id: annotationId,
      resolved_at: at,
    })
    .where(eq(approvalGates.id, gate.id))
    .run();

  const review = reviewEntry(db, gate);
  if (review) finishReview(db, review, input, at);
  const cancelledChildren: Array<FactoryEventEnvelope> = [];
  const settled = transitionRun(db, {
    runId: gate.run_id,
    from: ["waiting-human-review"],
    to: nextStatus,
    kind: "approval",
    actor: reviewer,
    set: {
      ...CLEAR_RUN_LEASE,
      human_verdict: humanVerdict,
      ...(input.decision === "rewind" && input.rewindToStage !== undefined ? { current_stage: input.rewindToStage } : {}),
    },
    at,
    sideWrites: () => {
      // A workflow may hold several reviews open. Once one is decided the run moves on, and asks for the rest again.
      supersedePendingApprovals(db, gate.run_id, at);
      if (nextStatus === "rejected") countRejection(db, { runId: gate.run_id, at });
      if (!rewind) return {};
      const { detail, events } = forgetPlanned(db, rewind, { actor: reviewer, at });
      cancelledChildren.push(...events);
      return rewind.entries.length > 0 ? detail : {};
    },
  });
  return { events: [...cancelledChildren, ...transitionEvents(settled)], nextStatus };
};

/** Where a rewind goes when the reviewer names no step: where the review says, else the step before it. `live` are the run's entries as they stand. */
export const rewindTargetOf = (live: ReadonlyArray<PlacedEntry>, gateId: string): string | undefined => {
  const review = live.find(({ activity_name, kind }) => activity_name === gateId && kind === "review");
  if (!review) return undefined;
  const wait = entryWait(review);
  const target = (wait?.kind === "review" ? wait.rewindTo : undefined) ?? entryBefore(live, review);
  return target && placeToGoBack(live, target);
};

/** A reviewer's decision with the step that a rewind goes back to. */
export const withRewindTarget = (db: ControlPlaneSqlite, gate: Pick<ApprovalGate, "run_id" | "gate_id">, input: ApprovalDecision): ApprovalDecision => {
  if (input.decision !== "rewind") return input;
  const live = liveEntries(db, gate.run_id);
  const target = input.rewindToStage === undefined ? rewindTargetOf(live, gate.gate_id) : placeToGoBack(live, input.rewindToStage);
  return target === undefined ? input : { ...input, rewindToStage: target };
};

/**
 * Check a reviewer's decision on a pending gate before anything else is written, returning the plan
 * of a rewind that forgets finished work.
 * - A gate whose run is no longer waiting for review is superseded, timing out its waiter, and the
 *   decision is refused with conflict, leaving the run and its annotations as they are (INV-DUR-017).
 * - A rewind goes back to an entry that has finished and still stands (INV-WF-019), and any other name is
 *   bad_request. It forgets that entry and what followed it. An operator's resume may name more than that.
 */
export const checkDecision = (
  db: ControlPlaneSqlite,
  gate: Pick<ApprovalGate, "id" | "run_id">,
  input: Pick<ApprovalDecision, "decision" | "rewindToStage">,
  at: string,
): RunResetPlan | undefined | ControlPlaneError => {
  const status = runStatus(db, gate.run_id);
  if (status !== "waiting-human-review") {
    supersedeApprovalGate(db, gate.id, at);
    return refuse("conflict", `Run "${gate.run_id}" is ${status ?? "gone"}, not waiting for review: approval gate "${gate.id}" is superseded`);
  }
  if (input.decision !== "rewind") return undefined;
  if (input.rewindToStage === undefined) {
    return refuse("bad_request", `Run "${gate.run_id}" has no step before this review to go back to`);
  }
  if ((findEntry(db, gate.run_id, input.rewindToStage)?.finished_seq ?? null) === null) {
    return refuse("bad_request", `Run "${gate.run_id}" has no finished step called "${input.rewindToStage}" to go back to`);
  }
  const planned = planRunReset(db, { runId: gate.run_id, toStage: input.rewindToStage, invalidateDownstream: true });
  return planned.ok ? planned.plan : refuse(planned.code, planned.message);
};

interface ReviewGate {
  readonly runId: string;
  readonly factoryId: string;
  readonly gateId: string;
  readonly reason: string;
  readonly at: string;
}

interface OpenedGate {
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
  supersedePendingApprovals(db, runId, at, gateId);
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
  insertSignal(db, {
    run_id: runId,
    stage_id: gateId,
    signal_name: humanApprovalSignalName(gateId),
    deferred_token: deferredToken,
    status: "waiting",
    sender: "workflow",
    note: reason,
    approval_id: approvalId,
    created_at: at,
  });
  return { approvalId, deferredToken };
};
