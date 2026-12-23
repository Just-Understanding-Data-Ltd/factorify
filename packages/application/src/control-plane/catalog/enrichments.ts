import { Schema } from "effect";
import { EnrichmentUpsertInputSchema, SimilarityQueryInputSchema } from "../schemas";
import { contract, READ, WRITE_IDEMPOTENT } from "./contract";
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
  summary: "Record what an enricher found out about a run, such as tags, a transcript or an embedding.",
  details: "It is kept by run, enricher, artifact and schema version. Sending it again changes only the fields that are given, and answers `cached` true.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/runs/:runId/enrichments", successStatus: 201 },
  input: Schema.Struct({ ...EnrichmentUpsertInputSchema.fields, ...RunIdInput.fields }),
  effects: WRITE_IDEMPOTENT,
});

export const findSimilarRuns = contract({
  id: "enrichments.findSimilar",
  summary: "Find a factory's runs whose enrichment embedding is close to a query vector.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/similarity" },
  input: Schema.Struct({ ...SimilarityQueryInputSchema.fields, factoryId: Schema.String }),
  effects: READ,
});

export const contracts = [listRunEnrichments, upsertRunEnrichment, findSimilarRuns] as const;
