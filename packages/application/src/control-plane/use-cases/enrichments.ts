/**
 * Run enrichments: what enrichers learn about a run's output (transcript, tags, items, features,
 * an embedding), and similarity search over those embeddings within a factory.
 */
import { Effect, Option, Schema } from "effect";
import { isEmbeddingVector, MAX_EMBEDDING_DIMENSIONS, type RunEnrichmentError } from "@tx-agent-kit/factory-runs";
import { ControlPlaneError } from "../schemas";
import { useCase } from "../use-case";
import * as contract from "../catalog/enrichments";

const MAX_TAGS = 100;

const badRequest = (message: string) => new ControlPlaneError({ code: "bad_request", message });

const fromEnrichmentError = ({ code, message }: RunEnrichmentError) => new ControlPlaneError({ code, message });

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

const isJsonArrayText = (raw: string): boolean => Option.exists(parseJson(raw), (value) => Array.isArray(value));

const isJsonObjectText = (raw: string): boolean =>
  Option.exists(parseJson(raw), (value) => typeof value === "object" && value !== null && !Array.isArray(value));

export const listRunEnrichments = useCase({
  ...contract.listRunEnrichments,
  deps: ["enrichmentRepo"],
  run: (deps, { runId }) =>
    deps.enrichmentRepo.listForRun(runId).pipe(
      Effect.mapError(fromEnrichmentError),
      Effect.map((enrichments) => ({ runId, enrichments })),
    ),
});

export const upsertRunEnrichment = useCase({
  ...contract.upsertRunEnrichment,
  deps: ["execRepo", "enrichmentRepo", "instrumentation"],
  run: (deps, { runId, ...input }) =>
    Effect.gen(function* () {
      const run = yield* deps.execRepo.getRun(runId);
      if (!run) return yield* new ControlPlaneError({ code: "not_found", message: `Run "${runId}" not found` });
      if (input.tags && input.tags.length > MAX_TAGS) return yield* badRequest(`tags exceeds maximum of ${MAX_TAGS} items`);
      if (input.embeddingVector && !isEmbeddingVector(input.embeddingVector)) {
        return yield* badRequest(`embeddingVector must contain 1..${MAX_EMBEDDING_DIMENSIONS} finite numbers`);
      }
      if (input.itemsJson !== undefined && !isJsonArrayText(input.itemsJson)) {
        return yield* badRequest("itemsJson must be a valid JSON array");
      }
      if (input.featuresJson !== undefined && !isJsonObjectText(input.featuresJson)) {
        return yield* badRequest("featuresJson must be a valid JSON object");
      }
      const out = yield* deps.enrichmentRepo
        .upsertForRun({ runId, factoryId: run.factory_id, input })
        .pipe(Effect.mapError(fromEnrichmentError));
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
        return yield* badRequest(`embeddingVector must contain 1..${MAX_EMBEDDING_DIMENSIONS} finite numbers`);
      }
      if (query.threshold !== undefined && (!Number.isFinite(query.threshold) || query.threshold <= 0 || query.threshold > 1)) {
        return yield* badRequest("threshold must be a finite number in (0, 1]");
      }
      const matches = yield* deps.enrichmentRepo.findSimilarInFactory(factoryId, query).pipe(Effect.mapError(fromEnrichmentError));
      return { factoryId, matches };
    }),
});

export const enrichmentUseCases = [listRunEnrichments, upsertRunEnrichment, findSimilarRuns] as const;
