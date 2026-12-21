/**
 * Work a run no longer stands on once it moves back or closes: the journalled results of stages a
 * reset or rewind runs again, and the approval gates it no longer waits on. Both join the caller's
 * transaction and keep their rows for history.
 */
import { and, eq, inArray, notInArray, type SQL } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { approvalGates, workflowJournal, workflowSignals } from "./schema.control-plane";

/**
 * Forget the journalled results of these stages of a run, so the resumed run executes them again.
 * The rows are kept for history, marked invalidated and re-keyed so their idempotency keys are free.
 * Returns the keys it freed.
 */
export const forgetStageResults = (
  db: ControlPlaneSqlite,
  runId: string,
  stageIds: ReadonlyArray<string>,
  at: string,
): ReadonlyArray<string> => {
  const live = db
    .select({ id: workflowJournal.id, idempotency_key: workflowJournal.idempotency_key })
    .from(workflowJournal)
    .where(
      and(
        eq(workflowJournal.run_id, runId),
        inArray(workflowJournal.activity_name, [...stageIds]),
        notInArray(workflowJournal.status, ["invalidated", "retired"]),
      ),
    )
    .all();
  for (const row of live) {
    db.update(workflowJournal)
      .set({ status: "invalidated", idempotency_key: `${row.idempotency_key}#invalidated:${row.id}`, updated_at: at })
      .where(eq(workflowJournal.id, row.id))
      .run();
  }
  return live.map((row) => row.idempotency_key);
};

/** Supersede the pending gates `which` selects, timing out their approval waiters with them. */
const supersedeGates = (db: ControlPlaneSqlite, which: SQL, at: string): void => {
  const pending = and(which, eq(approvalGates.status, "pending"));
  db.update(workflowSignals)
    .set({ status: "timed_out" })
    .where(
      and(
        eq(workflowSignals.status, "waiting"),
        inArray(workflowSignals.approval_id, db.select({ id: approvalGates.id }).from(approvalGates).where(pending)),
      ),
    )
    .run();
  db.update(approvalGates).set({ status: "superseded", resolved_at: at }).where(pending).run();
};

/**
 * Supersede every pending gate of a run: a resumed run no longer waits on them. Their approval
 * waiters time out with them, so a reviewer's next signal reaches the gate the run waits on now.
 */
export const supersedePendingApprovals = (db: ControlPlaneSqlite, runId: string, at: string): void =>
  supersedeGates(db, eq(approvalGates.run_id, runId), at);

/** Supersede one pending gate whose run no longer waits on it (INV-DUR-017), timing out its waiter. */
export const supersedeApprovalGate = (db: ControlPlaneSqlite, approvalId: string, at: string): void =>
  supersedeGates(db, eq(approvalGates.id, approvalId), at);
