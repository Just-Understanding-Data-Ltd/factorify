import { Schema } from "effect";
import { EnrichmentUpsertInputSchema, SimilarityQueryInputSchema } from "../schemas";
import { contract } from "./contract";
import { RunIdInput } from "./runs";

export const listRunEnrichments = contract({
  id: "enrichments.list",
  summary: "List the enrichments recorded for a run.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/enrichments" },
  input: RunIdInput,
});

export const upsertRunEnrichment = contract({
  id: "enrichments.upsert",
  summary: "Record an enricher's output for a run; the same enricher and artifact is served from cache.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/runs/:runId/enrichments", successStatus: 201 },
  input: Schema.Struct({ ...EnrichmentUpsertInputSchema.fields, ...RunIdInput.fields }),
  effects: { idempotent: true },
});

export const findSimilarRuns = contract({
  id: "enrichments.findSimilar",
  summary: "Find a factory's runs whose enrichment embedding is close to a query vector.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/similarity" },
  input: Schema.Struct({ ...SimilarityQueryInputSchema.fields, factoryId: Schema.String }),
  effects: { readOnly: true, idempotent: true },
});

export const enrichmentContracts = [listRunEnrichments, upsertRunEnrichment, findSimilarRuns] as const;