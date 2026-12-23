/** What the completion of an attempt reads and writes of its run. Both join the completion's transaction. */
import { eq, sql } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import type { RunColumnPatch } from "./run-state-machine";
import { factoryRuns } from "./schema";

/** The run that an attempt reports on, or undefined for one that does not exist. */
export const findCompletingRun = (db: ControlPlaneSqlite, runId: string) =>
  db
    .select({
      factory_id: factoryRuns.factory_id,
      queue_id: factoryRuns.queue_id,
      arm_id: factoryRuns.arm_id,
      attempts: factoryRuns.attempts,
      rubric_score: factoryRuns.rubric_score,
    })
    .from(factoryRuns)
    .where(eq(factoryRuns.id, runId))
    .get();

/** The columns of what an attempt reported. The run keeps what it had wherever the attempt says nothing. */
export const reportedResult = (reported: {
  readonly rubricScore?: number | undefined;
  readonly blockerCount?: number | undefined;
  readonly artifactUri?: string | undefined;
  readonly artifactSha256?: string | undefined;
}): RunColumnPatch => ({
  rubric_score: sql`COALESCE(${reported.rubricScore ?? null}, ${factoryRuns.rubric_score})`,
  blocker_count: sql`COALESCE(${reported.blockerCount ?? null}, ${factoryRuns.blocker_count})`,
  final_artifact_uri: sql`COALESCE(${reported.artifactUri ?? null}, ${factoryRuns.final_artifact_uri})`,
  final_artifact_sha256: sql`COALESCE(${reported.artifactSha256 ?? null}, ${factoryRuns.final_artifact_sha256})`,
});
