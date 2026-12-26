import {
  CreateProviderInputSchema,
  PublicOAuthFlowViewSchema,
  PublicProviderViewSchema,
  UpdateProviderInputSchema,
  WorkerCredentialsSchema,
  WorkerOAuthPollSchema,
  WorkerOAuthReportSchema,
} from "@domains/agents/api";
import { ProviderReserveSchema } from "@factorify/config/schema";
import { Schema } from "effect";
import { contract, DELETE, Done, READ, WRITE, WRITE_IDEMPOTENT } from "../../platform/contract";

const ReserveFloorPct = Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 95 })));

const ProviderIdInput = Schema.Struct({ providerId: Schema.String });

/** A sign-in flow, under its provider as its route names it. */
const ProviderFlowInput = Schema.Struct({ ...ProviderIdInput.fields, flowId: Schema.String });

/** A provider with what config.toml says of it. */
const ProviderViewSchema = Schema.Struct({
  ...PublicProviderViewSchema.fields,
  /** What is kept back of its limits. Absent from an older control plane. */
  reserve: Schema.optionalKey(ProviderReserveSchema),
}).annotate({ identifier: "Provider" });

const ProviderOutput = Schema.Struct({ provider: ProviderViewSchema });
const FlowOutput = Schema.Struct({ flow: PublicOAuthFlowViewSchema });

export const resolveWorkerCredentials = contract({
  id: "providers.resolveCredentials",
  summary: "Give a worker a provider's decrypted credentials.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/credentials/resolve" },
  input: ProviderIdInput,
  output: WorkerCredentialsSchema,
  effects: READ,
});

export const pollOAuthFlows = contract({
  id: "providers.pollOAuth",
  summary: "Hand a worker the sign-in flows waiting for it, the codes operators have submitted, and the enabled providers.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/oauth/poll" },
  input: Schema.Struct({ workerId: Schema.String }),
  output: WorkerOAuthPollSchema,
  effects: WRITE,
});

export const reportOAuthProgress = contract({
  id: "providers.reportOAuth",
  summary: "Record a worker's progress on a sign-in flow, and for each provider the sign-in state, the models and what is left of the limits it found.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/oauth/update" },
  input: WorkerOAuthReportSchema,
  output: Done,
  effects: WRITE,
});

export const listProviders = contract({
  id: "providers.list",
  summary: "List every provider with its sign-in state, what is left of its limits and its models, each with the settings it takes. Keys appear only as a masked hint.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/providers" },
  input: Schema.Struct({}),
  output: Schema.Struct({ providers: Schema.Array(ProviderViewSchema) }),
});

export const createProvider = contract({
  id: "providers.create",
  summary: "Add a custom provider, optionally with an API key stored encrypted.",
  details: "It gets a `[[providers]]` block in config.toml, where what holds for it alone is set.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/providers", successStatus: 201 },
  input: CreateProviderInputSchema,
  output: ProviderOutput,
  effects: WRITE,
});

export const startProviderOAuth = contract({
  id: "providers.startOAuth",
  summary: "Start a sign-in flow for a provider, for the named worker to pick up and drive, or else any.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/providers/:providerId/oauth/start", successStatus: 201 },
  input: Schema.Struct({ ...ProviderIdInput.fields, authMethod: Schema.optionalKey(Schema.String), workerId: Schema.optionalKey(Schema.String) }),
  output: FlowOutput,
  effects: WRITE,
});

export const getProviderOAuthFlow = contract({
  id: "providers.getOAuthFlow",
  summary: "Read a sign-in flow: its status, sign-in URL and the worker's last message.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/providers/:providerId/oauth/flows/:flowId" },
  input: ProviderFlowInput,
  output: FlowOutput,
});

export const submitProviderOAuthCode = contract({
  id: "providers.submitOAuthCode",
  summary: "Pass the one-time code the operator copied from the sign-in page to the worker's login.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/providers/:providerId/oauth/flows/:flowId/code" },
  input: Schema.Struct({ ...ProviderFlowInput.fields, code: Schema.String }),
  output: FlowOutput,
  effects: WRITE,
});

export const cancelProviderOAuth = contract({
  id: "providers.cancelOAuth",
  summary: "Cancel a sign-in flow. A flow that has already ended keeps its final state.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/providers/:providerId/oauth/flows/:flowId/cancel" },
  input: ProviderFlowInput,
  output: FlowOutput,
  effects: WRITE_IDEMPOTENT,
});

export const clearProviderApiKey = contract({
  id: "providers.clearApiKey",
  summary: "Remove a provider's stored API key, returning it to OAuth sign-in.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/providers/:providerId/key" },
  input: ProviderIdInput,
  output: ProviderOutput,
  effects: DELETE,
});

export const updateProvider = contract({
  id: "providers.update",
  summary: "Change a provider's name, auth mode, key, paths, base URL, default model or reserve, or turn it off.",
  details: "`reserveFloorPct` is the percentage of each of its limits that is kept back while provider pacing is on. It is written to its `[[providers]]` block in config.toml and counts at once. `null` leaves it to `[provider_pacing]` again. With `stopAtReserve` the provider is not asked at all once only its reserve is left: a step that has nobody else waits, and uses up none of its tries.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/providers/:providerId" },
  input: Schema.Struct({ ...ProviderIdInput.fields, ...UpdateProviderInputSchema.fields, reserveFloorPct: Schema.optionalKey(Schema.NullOr(ReserveFloorPct)), stopAtReserve: Schema.optionalKey(Schema.Boolean) }),
  output: ProviderOutput,
  effects: WRITE_IDEMPOTENT,
});

export const deleteProvider = contract({
  id: "providers.delete",
  summary: "Delete a custom provider. Built-in providers cannot be deleted.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/providers/:providerId" },
  input: ProviderIdInput,
  output: Done,
  effects: DELETE,
});

export const contracts = [resolveWorkerCredentials, pollOAuthFlows, reportOAuthProgress, listProviders, createProvider, startProviderOAuth, getProviderOAuthFlow, submitProviderOAuthCode, cancelProviderOAuth, clearProviderApiKey, updateProvider, deleteProvider] as const;
