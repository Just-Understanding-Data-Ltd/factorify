/**
 * Run enrichments on the control-plane SQLite database: what enrichers learn about a run's output
 * (transcript, tags, items, features, an embedding), cached per enricher, artifact and schema
 * version, and similarity search over the stored embeddings of a factory.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { Data, Effect, Option, Schema } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { findSimilarOutputs, type SimilarityCandidate, type SimilarityMatch } from "./enrichment";
import { runEnrichments } from "./schema.control-plane";

export type RunEnrichment = typeof runEnrichments.$inferSelect;

export interface RunEnrichmentInput {
  readonly enricherId: string;
  readonly schemaVersion?: string | undefined;
  readonly artifactSha256?: string | undefined;
  readonly transcriptText?: string | undefined;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly itemsJson?: string | undefined;
  readonly featuresJson?: string | undefined;
  readonly embeddingModel?: string | undefined;
  readonly embeddingVector?: ReadonlyArray<number> | undefined;
}

export interface SimilarityQuery {
  readonly embeddingVector: ReadonlyArray<number>;
  readonly embeddingModel?: string | undefined;
  readonly threshold?: number | undefined;
  readonly limit?: number | undefined;
  readonly excludeRunId?: string | undefined;
}

export class RunEnrichmentError extends Data.TaggedError("RunEnrichmentError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

export const MAX_EMBEDDING_DIMENSIONS = 4096;

/** The most recent embeddings of a factory that one similarity search compares against. */
const SIMILARITY_CANDIDATE_LIMIT = 500;

/** An embedding is 1 to MAX_EMBEDDING_DIMENSIONS finite numbers. */
export const isEmbeddingVector = (vector: ReadonlyArray<number>): boolean =>
  vector.length > 0 && vector.length <= MAX_EMBEDDING_DIMENSIONS && vector.every((v) => Number.isFinite(v));

const decodeVector = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Number)));

/** A stored embedding, or none when its JSON is missing, malformed or not a valid embedding. */
const storedVector = (raw: string | null): ReadonlyArray<number> | undefined =>
  raw ? Option.getOrUndefined(Option.filter(decodeVector(raw), isEmbeddingVector)) : undefined;

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, RunEnrichmentError> =>
  Effect.try({
    try: body,
    catch: (err) => new RunEnrichmentError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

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
          const embeddingJson = input.embeddingVector ? JSON.stringify(input.embeddingVector) : undefined;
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
                ...(input.embeddingModel !== undefined ? { embedding_model: input.embeddingModel } : {}),
                ...(embeddingJson !== undefined ? { embedding_json: embeddingJson } : {}),
                updated_at: ts,
              })
              .where(eq(runEnrichments.id, existing.id))
              .run();
            return { id: existing.id, cached: true };
          }

          const id = `enr_${randomUUID().slice(0, 12)}`;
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
              embedding_model: input.embeddingModel ?? null,
              embedding_json: embeddingJson ?? null,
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

  /**
   * The factory's runs whose stored embedding is close to the query vector, among its 500 most
   * recently updated embeddings (of one model when the query names it). Stored embeddings that do
   * not parse as a valid vector are skipped.
   */
  findSimilarInFactory: (
    factoryId: string,
    query: SimilarityQuery,
  ): Effect.Effect<ReadonlyArray<SimilarityMatch>, RunEnrichmentError> =>
    attempt("all", () =>
      db
        .select({
          run_id: runEnrichments.run_id,
          enricher_id: runEnrichments.enricher_id,
          embedding_json: runEnrichments.embedding_json,
        })
        .from(runEnrichments)
        .where(
          and(
            eq(runEnrichments.factory_id, factoryId),
            isNotNull(runEnrichments.embedding_json),
            query.embeddingModel ? eq(runEnrichments.embedding_model, query.embeddingModel) : undefined,
          ),
        )
        .orderBy(desc(runEnrichments.updated_at))
        .limit(SIMILARITY_CANDIDATE_LIMIT)
        .all(),
    ).pipe(
      Effect.map((rows) =>
        findSimilarOutputs({
          queryVector: query.embeddingVector,
          candidates: rows.flatMap((row): ReadonlyArray<SimilarityCandidate> => {
            const vector = storedVector(row.embedding_json);
            return vector ? [{ runId: row.run_id, enricherId: row.enricher_id, vector }] : [];
          }),
          ...(query.threshold !== undefined ? { threshold: query.threshold } : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
          ...(query.excludeRunId ? { excludeRunId: query.excludeRunId } : {}),
        }),
      ),
    ),
});

export type RunEnrichments = ReturnType<typeof makeRunEnrichments>;
