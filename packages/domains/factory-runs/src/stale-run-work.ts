/**
 * The approval gates a run no longer waits on once it moves back or closes. These join the caller's
 * transaction and keep their rows for history.
 */
import { and, eq, inArray, type SQL } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { approvalGates, workflowSignals } from "./schema";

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
