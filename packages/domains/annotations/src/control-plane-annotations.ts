/**
 * Control-plane annotations other domains write while they resolve a run (an approval gate's
 * human verdict). They take the caller's Drizzle handle, so they join its transaction.
 *
 * The control-plane annotations table has no Drizzle definition yet: its name collides with the
 * edge annotations scaffold in ./schema.ts, which has a different shape (see
 * docs/design/control-plane-on-drizzle.md, step 4). Until then the statement is parameterised
 * Drizzle `sql`. Callers keep this signature when the body moves to the converged table.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";

export interface RunVerdictAnnotation {
  readonly runId: string;
  readonly factoryId: string;
  readonly verdict: "good" | "bad" | "rewind";
  readonly reviewer: string;
  readonly note: string | null;
  readonly tags: ReadonlyArray<string>;
  readonly criterionOverridesJson: string;
  /** Whether the AI passed the run (1 or 0), or null when the run has no rubric score. */
  readonly aiPassed: number | null;
  readonly createdAt: string;
}

/** Record a reviewer's verdict on a run next to the AI's. Returns the annotation id. */
export const insertRunVerdictAnnotation = (db: ControlPlaneSqlite, annotation: RunVerdictAnnotation): string => {
  const id = `ann_${randomUUID().slice(0, 12)}`;
  db.run(sql`INSERT INTO annotations
    (id, run_id, factory_id, verdict, reviewer, note, tags_json, criterion_overrides_json, ai_passed, created_at)
    VALUES (${id}, ${annotation.runId}, ${annotation.factoryId}, ${annotation.verdict}, ${annotation.reviewer},
      ${annotation.note}, ${JSON.stringify(annotation.tags)}, ${annotation.criterionOverridesJson},
      ${annotation.aiPassed}, ${annotation.createdAt})`);
  return id;
};
