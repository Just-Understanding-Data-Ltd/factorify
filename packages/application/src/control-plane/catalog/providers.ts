import { OptionDescriptorSchema, ProviderModelSchema } from "@factorify/provider-core/model";
import { Schema } from "effect";
import { contract, DELETE, READ, WRITE, WRITE_IDEMPOTENT } from "./contract";

const AuthMode = Schema.Literals(["oauth", "api_key"]);

const ProviderIdInput = Schema.Struct({ providerId: Schema.String });

/** A sign-in flow, under its provider as its route names it. */
const ProviderFlowInput = Schema.Struct({ ...ProviderIdInput.fields, flowId: Schema.String });

export const resolveWorkerCredentials = contract({
  id: "providers.resolveCredentials",
  summary: "Give a worker a provider's decrypted credentials. Only a worker holding the bearer token may call it.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/credentials/resolve" },
  input: ProviderIdInput,
  effects: READ,
});

export const pollOAuthFlows = contract({
  id: "providers.pollOAuth",
  summary: "Hand a worker the sign-in flows waiting for it, the codes operators have submitted, and the enabled providers.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/oauth/poll" },
  input: Schema.Struct({ workerId: Schema.String }),
  effects: WRITE,
});

export const reportOAuthProgress = contract({
  id: "providers.reportOAuth",
  summary: "Record a worker's progress on a sign-in flow and the sign-in state and models it found for each provider.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/workers/oauth/update" },
  input: Schema.Struct({
    flowId: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(
      Schema.Literals(["pending", "awaiting_url", "awaiting_code", "authenticated", "failed", "cancelled"]),
    ),
    signInUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
    userCode: Schema.optionalKey(Schema.NullOr(Schema.String)),
    detailMessage: Schema.optionalKey(Schema.NullOr(Schema.String)),
    providerStatuses: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          providerId: Schema.String,
          oauthStatus: Schema.Literals(["unknown", "authenticated", "unauthenticated", "pending"]),
          oauthAccount: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
    workerId: Schema.optionalKey(Schema.String),
    providerModels: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          providerId: Schema.String,
          models: Schema.Array(ProviderModelSchema),
          fallbackOptions: Schema.Array(OptionDescriptorSchema),
        }),
      ),
    ),
  }),
  effects: WRITE,
});

export const listProviders = contract({
  id: "providers.list",
  summary: "List every provider with its sign-in state and its models, each with the settings it takes. Keys appear only as a masked hint.",
  auth: "tailscale-operator",
  alsoFor: "workers",
  http: { method: "GET", path: "/v1/providers" },
  input: Schema.Struct({}),
});

export const createProvider = contract({
  id: "providers.create",
  summary: "Add a custom provider, optionally with an API key stored encrypted.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/providers", successStatus: 201 },
  input: Schema.Struct({
    providerId: Schema.String,
    displayName: Schema.String,
    protocol: Schema.String,
    authMode: Schema.optionalKey(AuthMode),
    apiKey: Schema.optionalKey(Schema.String),
    binaryPath: Schema.optionalKey(Schema.String),
    homePath: Schema.optionalKey(Schema.String),
    baseUrl: Schema.optionalKey(Schema.String),
    defaultModel: Schema.optionalKey(Schema.String),
  }),
  effects: WRITE,
});

export const startProviderOAuth = contract({
  id: "providers.startOAuth",
  summary: "Start a sign-in flow for a provider, for a worker to pick up and drive.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/providers/:providerId/oauth/start", successStatus: 201 },
  input: Schema.Struct({ ...ProviderIdInput.fields, authMethod: Schema.optionalKey(Schema.String) }),
  effects: WRITE,
});

export const getProviderOAuthFlow = contract({
  id: "providers.getOAuthFlow",
  summary: "Read a sign-in flow: its status, sign-in URL and the worker's last message.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/providers/:providerId/oauth/flows/:flowId" },
  input: ProviderFlowInput,
});

export const submitProviderOAuthCode = contract({
  id: "providers.submitOAuthCode",
  summary: "Pass the one-time code the operator copied from the sign-in page to the worker's login.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/providers/:providerId/oauth/flows/:flowId/code" },
  input: Schema.Struct({ ...ProviderFlowInput.fields, code: Schema.String }),
  effects: WRITE,
});

export const cancelProviderOAuth = contract({
  id: "providers.cancelOAuth",
  summary: "Cancel a sign-in flow. A flow that has already ended keeps its final state.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/providers/:providerId/oauth/flows/:flowId/cancel" },
  input: ProviderFlowInput,
  effects: WRITE_IDEMPOTENT,
});

export const clearProviderApiKey = contract({
  id: "providers.clearApiKey",
  summary: "Remove a provider's stored API key, returning it to OAuth sign-in.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/providers/:providerId/key" },
  input: ProviderIdInput,
  effects: DELETE,
});

export const updateProvider = contract({
  id: "providers.update",
  summary: "Change a provider's name, auth mode, key, paths, base URL or default model, or turn it off.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/providers/:providerId" },
  input: Schema.Struct({
    ...ProviderIdInput.fields,
    displayName: Schema.optionalKey(Schema.String),
    enabled: Schema.optionalKey(Schema.Boolean),
    authMode: Schema.optionalKey(AuthMode),
    apiKey: Schema.optionalKey(Schema.String),
    binaryPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
    homePath: Schema.optionalKey(Schema.NullOr(Schema.String)),
    baseUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
    defaultModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  effects: WRITE_IDEMPOTENT,
});

export const deleteProvider = contract({
  id: "providers.delete",
  summary: "Delete a custom provider. Built-in providers cannot be deleted.",
  auth: "tailscale-operator",
  http: { method: "DELETE", path: "/v1/providers/:providerId" },
  input: ProviderIdInput,
  effects: DELETE,
});

export const contracts = [resolveWorkerCredentials, pollOAuthFlows, reportOAuthProgress, listProviders, createProvider, startProviderOAuth, getProviderOAuthFlow, submitProviderOAuthCode, cancelProviderOAuth, clearProviderApiKey, updateProvider, deleteProvider] as const;
