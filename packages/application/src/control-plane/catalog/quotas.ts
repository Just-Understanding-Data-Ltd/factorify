import { Schema } from "effect";
import { ProviderQuotaUpsertInputSchema } from "../schemas-execution";
import { contract, WRITE_IDEMPOTENT } from "./contract";

export const listProviderQuotas = contract({
  id: "quotas.list",
  summary: "List every provider's remaining quota with its current pacing weight and the pacing config.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/bandits/provider-quotas" },
  input: Schema.Struct({}),
});

export const upsertProviderQuota = contract({
  id: "quotas.upsert",
  summary: "Record a provider's remaining quota and return its new pacing weight.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/provider-quotas" },
  input: ProviderQuotaUpsertInputSchema,
  effects: WRITE_IDEMPOTENT,
});

export const contracts = [listProviderQuotas, upsertProviderQuota] as const;
