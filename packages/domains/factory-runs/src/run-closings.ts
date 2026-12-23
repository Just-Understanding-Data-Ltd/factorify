/**
 * What is known of a run only while it ends: how its work was approved, what it was held to and what it counts as.
 * A factory that is loaded again overwrites the rest, so every end of a run keeps them in a row that nothing changes.
 * What the run cost is not among them: a run that has ended can still be billed, reopened and judged.
 */
import { and, count, desc, eq, sql } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { approvedByPerson, finishedEntries, liveEntries } from "./run-entries";
import { heldTo } from "./run-version-pin";
import type { RunStatus } from "./run-status";
import { approvalGates, runClosings } from "./schema";

/** The table of `runClosings`, for the database to be made with. */
export const RUN_CLOSINGS_DDL = `
CREATE TABLE IF NOT EXISTS run_closings (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  closing INTEGER NOT NULL,
  closed_at TEXT NOT NULL,
  status TEXT NOT NULL,
  approved_by TEXT,
  rubric_id TEXT,
  rubric_version TEXT,
  pass_mark REAL NOT NULL,
  unit_name TEXT,
  units INTEGER
);
CREATE INDEX IF NOT EXISTS idx_run_closings_run ON run_closings(run_id);
`;

type ApprovedBy = NonNullable<(typeof runClosings.$inferSelect)["approved_by"]>;

/**
 * Who approved the work of a run that passes now: a person, at any of its reviews, or else whatever let the last one
 * go. `mode` is who approves the factory's work as it stands, which tells only of a run without a review.
 */
const approvedBy = (db: ControlPlaneSqlite, runId: string, mode: string | null): ApprovedBy => {
  const entries = liveEntries(db, runId);
  if (approvedByPerson(entries)) return "person";
  const last = finishedEntries(entries)
    .filter(({ row, outcome }) => row.kind === "review" && outcome.ok)
    .at(-1);
  if (!last) return mode === "review_after" ? "nobody_yet" : "no_review";
  const gate = db
    .select({ mode: approvalGates.mode })
    .from(approvalGates)
    .where(and(eq(approvalGates.run_id, runId), eq(approvalGates.gate_id, last.row.activity_name), eq(approvalGates.decision, "approved")))
    .orderBy(desc(approvalGates.resolved_at), desc(sql`rowid`))
    .limit(1)
    .get();
  return gate?.mode === "review_after" ? "nobody_yet" : "rule";
};

/** Keep how a run ends now. Joins the caller's transaction, which has moved the run to `status`. */
export const recordClosing = (db: ControlPlaneSqlite, { runId, status, at }: { readonly runId: string; readonly status: RunStatus; readonly at: string }): void => {
  const closing = (db.select({ n: count() }).from(runClosings).where(eq(runClosings.run_id, runId)).get()?.n ?? 0) + 1;
  const { rubric, unit, approvalMode } = heldTo(db, runId);
  db.insert(runClosings)
    .values({
      id: `cls_${runId}_${closing}`,
      run_id: runId,
      closing,
      closed_at: at,
      status,
      approved_by: status === "passed" ? approvedBy(db, runId, approvalMode) : null,
      rubric_id: rubric.id,
      rubric_version: rubric.version,
      pass_mark: rubric.passMark,
      unit_name: unit,
      units: unit === null ? null : status === "passed" ? 1 : 0,
    })
    .run();
};
