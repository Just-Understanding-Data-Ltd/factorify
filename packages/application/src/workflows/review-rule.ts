/** Who approves a run's work: what its factory says as it stands now, for a review that is asked for and for one that waits already. */
import { Effect } from "effect";
import {
  answerWait,
  type FactoryEventEnvelope,
  findWorkflowRun,
  lastVerdict,
  liveEntries,
  recordDecidedGate,
  type RunEntryRow,
  runsWithOpenReview,
  type WorkflowRun,
} from "@domains/factory-runs";
import { attempt, type ControlPlaneSqlite, inTransaction } from "@factorify/runtime";
import { passesByRule } from "@factorify/sdk/protocol";
import type { ControlPlaneDeps } from "../platform/use-case";
import { counted } from "../platform/words";

type RunWithId = WorkflowRun & { readonly runId: string };

export const ruleOf = ({ approval_mode: approvalMode, auto_approve_min_score: autoApproveMinScore, pass_threshold: passMark }: WorkflowRun) => ({
  approvalMode,
  autoApproveMinScore,
  passMark,
});

/** Whether the factory's rule passes a review of this run, and why, for the reviewer and for whoever looks back. */
export const judgeReview = (db: ControlPlaneSqlite, run: RunWithId): { readonly passed: boolean; readonly reason: string } => {
  const rule = ruleOf(run);
  const verdict = lastVerdict(liveEntries(db, run.runId));
  const passed = passesByRule(rule, verdict);
  if (rule.approvalMode === "review_after") return { passed, reason: "Nobody was asked. A person approves or rejects this factory's work once it is done." };
  if (rule.approvalMode !== "auto_approve") return { passed, reason: "A person decides on this factory's work" };
  const scored = verdict
    ? `It scored ${verdict.score} with ${counted(verdict.blockers, "hard blocker")}, and the rule asks for ${rule.autoApproveMinScore ?? rule.passMark} with none.`
    : "Nothing scored it.";
  return { passed, reason: `${passed ? "Approved" : "Not approved"} by the factory's rule. ${scored}` };
};

/** Finish a review that the rule passes, and wake its run if it was held for it. Its gate says whether nobody was asked at all. Returns the events recorded. */
export const approveByRule = (
  db: ControlPlaneSqlite,
  row: RunEntryRow,
  { run, note, at }: { readonly run: WorkflowRun; readonly note: string; readonly at: string },
): ReadonlyArray<FactoryEventEnvelope> => {
  const by = "system:auto_approve";
  const mode = run.approval_mode === "review_after" ? run.approval_mode : "auto_approve";
  recordDecidedGate(db, { runId: row.run_id, factoryId: run.factory_id, gateId: row.activity_name, decision: "approved", mode, by, note, at });
  return answerWait(db, row, { outcome: { ok: true, value: { by, note, automatic: true } }, actor: by, reason: "approval_rule", at });
};

/** Finish every open review of a run if the rule passes its work. Returns the events recorded, or nothing when a person is still to decide. */
const letGo = (db: ControlPlaneSqlite, runId: string, at: string): ReadonlyArray<FactoryEventEnvelope> | undefined => {
  const run = findWorkflowRun(db, runId);
  const open = liveEntries(db, runId).filter((row) => row.kind === "review" && row.finished_seq === null);
  if (!run || open.length === 0) return undefined;
  const { passed, reason: note } = judgeReview(db, { ...run, runId });
  return passed ? open.flatMap((row) => approveByRule(db, row, { run, note, at })) : undefined;
};

/** How many of a factory's runs have a review open that nobody has answered. */
export const countWaiting = ({ db }: Pick<ControlPlaneDeps, "db">, factoryId: string) => attempt("all", () => runsWithOpenReview(db.orm, factoryId).length);

/**
 * Look at every open review of a factory's runs by the rule as it stands now, and let the runs go on whose work it
 * passes. Each run is a transaction of its own, so doing it again after a crash lets the rest go.
 */
export const letWaitingRunsGo = (deps: Pick<ControlPlaneDeps, "db" | "instrumentation">, factoryId: string) =>
  Effect.gen(function* () {
    const { orm } = deps.db;
    const runIds = yield* attempt("all", () => runsWithOpenReview(orm, factoryId));
    let wentOn = 0;
    for (const runId of runIds) {
      const events = yield* inTransaction(orm, (tx) => letGo(tx, runId, new Date().toISOString()));
      for (const event of events ?? []) deps.instrumentation.announce(event);
      if (events) wentOn++;
    }
    return { wentOn, waiting: yield* countWaiting(deps, factoryId) };
  });
