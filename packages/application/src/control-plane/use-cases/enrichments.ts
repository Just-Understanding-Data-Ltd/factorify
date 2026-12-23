/**
 * Run enrichments: what enrichers learn about a run's output (transcript, tags, items, features).
 */
import { Effect, Option } from "effect";
import { decodeJson, isJsonObject } from "@factorify/runtime";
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
        },
      });
      return { ok: true as const, ...out };
    }),
});

export const enrichmentUseCases = [listRunEnrichments, upsertRunEnrichment] as const;
