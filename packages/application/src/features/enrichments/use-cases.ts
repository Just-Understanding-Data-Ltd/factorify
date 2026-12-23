/**
 * Run enrichments: what enrichers learn about a run's output (transcript, tags, items, features).
 */
import { Effect, Option } from "effect";
import { decodeJson, isJsonObject } from "@factorify/runtime";
import { refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";

const MAX_TAGS = 100;

export const listRunEnrichments = useCase({
  ...contract.listRunEnrichments,
  deps: ["runEnrichments"],
  run: (deps, { runId }) => deps.runEnrichments.listForRun(runId).pipe(Effect.map((enrichments) => ({ runId, enrichments }))),
});

export const upsertRunEnrichment = useCase({
  ...contract.upsertRunEnrichment,
  deps: ["dispatch", "runEnrichments", "instrumentation"],
  run: (deps, { runId, ...input }) =>
    Effect.gen(function* () {
      const run = yield* deps.dispatch.requireRun(runId);
      if (input.tags && input.tags.length > MAX_TAGS) return yield* refuse("bad_request", `tags exceeds maximum of ${MAX_TAGS} items`);
      if (input.itemsJson !== undefined && !Option.exists(decodeJson(input.itemsJson), Array.isArray)) {
        return yield* refuse("bad_request", "itemsJson must be a valid JSON array");
      }
      if (input.featuresJson !== undefined && !Option.exists(decodeJson(input.featuresJson), isJsonObject)) {
        return yield* refuse("bad_request", "featuresJson must be a valid JSON object");
      }
      const out = yield* deps.runEnrichments.upsertForRun({ runId, factoryId: run.factory_id, input });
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
