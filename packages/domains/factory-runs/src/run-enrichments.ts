/**
 * Run enrichments on the control-plane SQLite database: what enrichers learn about a run's output
 * (transcript, tags, items, features), cached per enricher, artifact and schema version.
 */
import { and, desc, eq } from "drizzle-orm";
import { Data, type Effect } from "effect";
import { newId, sqliteAttempt, type ControlPlaneSqlite } from "@factorify/runtime";
import { runEnrichments } from "./schema";

export type RunEnrichment = typeof runEnrichments.$inferSelect;

export interface RunEnrichmentInput {
  readonly enricherId: string;
  readonly schemaVersion?: string | undefined;
  readonly artifactSha256?: string | undefined;
  readonly transcriptText?: string | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly itemsJson?: string | undefined;
  readonly featuresJson?: string | undefined;
}

export class RunEnrichmentError extends Data.TaggedError("RunEnrichmentError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

const attempt = sqliteAttempt((failure) => new RunEnrichmentError(failure));

/** The run enrichments service on the control-plane database. */
export const makeRunEnrichments = (db: ControlPlaneSqlite) => ({
  /**
   * Record an enricher's output. A repeat for the same run, enricher, artifact and schema version
   * is `cached`: it keeps the row and overwrites only the fields this call supplies.
   */
  upsertForRun: (params: {
    readonly runId: string;
    readonly factoryId: string;
    readonly input: RunEnrichmentInput;
  }): Effect.Effect<{ readonly id: string; readonly cached: boolean }, RunEnrichmentError> =>
    attempt("tx", () =>
      db.transaction(
        (tx) => {
          const { runId, factoryId, input } = params;
          const ts = new Date().toISOString();
          const schemaVersion = input.schemaVersion ?? "1.0.0";
          const artifactSha256 = input.artifactSha256 ?? "";
          const tagsJson = input.tags !== undefined ? JSON.stringify(input.tags) : undefined;
          const existing = tx
            .select({ id: runEnrichments.id })
            .from(runEnrichments)
            .where(
              and(
                eq(runEnrichments.run_id, runId),
                eq(runEnrichments.enricher_id, input.enricherId),
                eq(runEnrichments.artifact_sha256, artifactSha256),
                eq(runEnrichments.schema_version, schemaVersion),
              ),
            )
            .get();

          if (existing) {
            tx.update(runEnrichments)
              .set({
                ...(input.transcriptText !== undefined ? { transcript_text: input.transcriptText } : {}),
                ...(tagsJson !== undefined ? { tags_json: tagsJson } : {}),
                ...(input.itemsJson !== undefined ? { items_json: input.itemsJson } : {}),
                ...(input.featuresJson !== undefined ? { features_json: input.featuresJson } : {}),
                updated_at: ts,
              })
              .where(eq(runEnrichments.id, existing.id))
              .run();
            return { id: existing.id, cached: true };
          }

          const id = newId("enr");
          tx.insert(runEnrichments)
            .values({
              id,
              run_id: runId,
              factory_id: factoryId,
              enricher_id: input.enricherId,
              schema_version: schemaVersion,
              artifact_sha256: artifactSha256,
              transcript_text: input.transcriptText ?? null,
              tags_json: tagsJson ?? "[]",
              items_json: input.itemsJson ?? "[]",
              features_json: input.featuresJson ?? "{}",
              created_at: ts,
              updated_at: ts,
            })
            .run();
          return { id, cached: false };
        },
        { behavior: "immediate" },
      ),
    ),

  /** Every enrichment of a run, most recently updated first. */
  listForRun: (runId: string): Effect.Effect<ReadonlyArray<RunEnrichment>, RunEnrichmentError> =>
    attempt("all", () =>
      db.select().from(runEnrichments).where(eq(runEnrichments.run_id, runId)).orderBy(desc(runEnrichments.updated_at)).all(),
    ),
});

export type RunEnrichments = ReturnType<typeof makeRunEnrichments>;
