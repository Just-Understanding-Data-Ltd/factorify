import { RunEnrichmentSchema } from "@domains/factory-runs/api";
import { Schema } from "effect";
import { EnrichmentUpsertInputSchema } from "../schemas";
import { contract, WRITE_IDEMPOTENT } from "./contract";
import { RunIdInput } from "./runs";

export const listRunEnrichments = contract({
  id: "enrichments.list",
  summary: "List the enrichments recorded for a run.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/enrichments" },
  input: RunIdInput,
  output: Schema.Struct({ runId: Schema.String, enrichments: Schema.Array(RunEnrichmentSchema) }),
});

export const upsertRunEnrichment = contract({
  id: "enrichments.upsert",
  summary: "Record what an enricher found out about a run, such as tags or a transcript.",
  details: "It is kept by run, enricher, artifact and schema version. Sending it again changes only the fields that are given, and answers `cached` true.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/runs/:runId/enrichments", successStatus: 201 },
  input: Schema.Struct({ ...EnrichmentUpsertInputSchema.fields, ...RunIdInput.fields }),
  output: Schema.Struct({ ok: Schema.Literal(true), id: Schema.String, cached: Schema.Boolean }),
  effects: WRITE_IDEMPOTENT,
});

export const contracts = [listRunEnrichments, upsertRunEnrichment] as const;
