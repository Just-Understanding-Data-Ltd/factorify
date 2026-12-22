/**
 * Run enrichments: what enrichers learn about a run's output (transcript, tags, items, features,
 * an embedding), and similarity search over those embeddings within a factory.
 */
import { Effect, Option } from "effect";
import { isEmbeddingVector, MAX_EMBEDDING_DIMENSIONS } from "@tx-agent-kit/factory-runs";
import { decodeJson, isJsonObject } from "@tx-agent-kit/runtime";
import { fromDomainError, refuse, useCase } from "../use-case";
import * as contract from "../catalog/enrichments";
import { requireRun } from "./runs";

const MAX_TAGS = 100;

export const listRunEnrichments = useCase({
  ...contract.listRunEnrichments,
  deps: ["enrichmentRepo"],
  run: (deps, { runId }) =>
    deps.enrichmentRepo.listForRun(runId).pipe(
      Effect.mapError(fromDomainError),
      Effect.map((enrichments) => ({ runId, enrichments })),
    ),
});

export const upsertRunEnrichment = useCase({
  ...contract.upsertRunEnrichment,
  deps: ["execRepo", "enrichmentRepo", "instrumentation"],
  run: (deps, { runId, ...input }) =>
    Effect.gen(function* () {
      const run = yield* requireRun(deps.execRepo, runId);
      if (input.tags && input.tags.length > MAX_TAGS) return yield* refuse("bad_request", `tags exceeds maximum of ${MAX_TAGS} items`);
      if (input.embeddingVector && !isEmbeddingVector(input.embeddingVector)) {
        return yield* refuse("bad_request", `embeddingVector must contain 1..${MAX_EMBEDDING_DIMENSIONS} finite numbers`);
      }
      if (input.itemsJson !== undefined && !Option.exists(decodeJson(input.itemsJson), Array.isArray)) {
        return yield* refuse("bad_request", "itemsJson must be a valid JSON array");
      }
      if (input.featuresJson !== undefined && !Option.exists(decodeJson(input.featuresJson), isJsonObject)) {
        return yield* refuse("bad_request", "featuresJson must be a valid JSON object");
      }
      const out = yield* deps.enrichmentRepo
        .upsertForRun({ runId, factoryId: run.factory_id, input })
        .pipe(Effect.mapError(fromDomainError));
      yield* deps.instrumentation.emit({
        eventType: "run_enriched",
        actor: "enricher",
        runId,
        factoryId: run.factory_id,
        payload: {
          enricherId: input.enricherId,
          cached: out.cached,
          tagCount: input.tags?.length ?? 0,
          hasTranscript: Boolean(input.transcriptText),
          hasEmbedding: Boolean(input.embeddingVector && input.embeddingVector.length > 0),
        },
      });
      return { ok: true as const, ...out };
    }),
});

export const findSimilarRuns = useCase({
  ...contract.findSimilarRuns,
  deps: ["enrichmentRepo"],
  run: (deps, { factoryId, ...query }) =>
    Effect.gen(function* () {
      if (!isEmbeddingVector(query.embeddingVector)) {
        return yield* refuse("bad_request", `embeddingVector must contain 1..${MAX_EMBEDDING_DIMENSIONS} finite numbers`);
      }
      if (query.threshold !== undefined && (!Number.isFinite(query.threshold) || query.threshold <= 0 || query.threshold > 1)) {
        return yield* refuse("bad_request", "threshold must be a finite number in (0, 1]");
      }
      const matches = yield* deps.enrichmentRepo.findSimilarInFactory(factoryId, query).pipe(Effect.mapError(fromDomainError));
      return { factoryId, matches };
    }),
});

export const enrichmentUseCases = [listRunEnrichments, upsertRunEnrichment, findSimilarRuns] as const;
