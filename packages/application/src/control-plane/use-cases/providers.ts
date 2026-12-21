/**
 * Providers: the agent CLIs and API endpoints a studio worker runs stages with. An operator adds,
 * edits and removes providers and signs them in; plaintext keys never leave the control plane
 * except to a worker holding the bearer token. Every change is audited and announced on the bus.
 */
import { Effect } from "effect";
import type { ProviderCredentialsError } from "@tx-agent-kit/agents";
import { ControlPlaneError } from "../schemas";
import { useCase } from "../use-case";
import * as contract from "../catalog/providers";

const providerNotFound = () => new ControlPlaneError({ code: "not_found", message: "Provider not found" });
const flowNotFound = () => new ControlPlaneError({ code: "not_found", message: "OAuth flow not found" });

const fromProviderError = ({ code, message }: ProviderCredentialsError) => new ControlPlaneError({ code, message });

/** A provider id is a lower-case slug: anything else becomes a hyphen, trimmed from the ends. */
const slugProviderId = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");

export const resolveWorkerCredentials = useCase({
  ...contract.resolveWorkerCredentials,
  deps: ["providerCredentials"],
  run: (deps, { providerId }) =>
    deps.providerCredentials.resolveForWorker(providerId).pipe(Effect.mapError(fromProviderError)),
});

export const pollOAuthFlows = useCase({
  ...contract.pollOAuthFlows,
  deps: ["providerCredentials"],
  run: (deps, { workerId }) =>
    deps.providerCredentials.pollOAuthFlowsForWorker(workerId).pipe(Effect.mapError(fromProviderError)),
});

export const reportOAuthProgress = useCase({
  ...contract.reportOAuthProgress,
  deps: ["providerCredentials", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      yield* deps.providerCredentials.updateOAuthFlowFromWorker(input).pipe(Effect.mapError(fromProviderError));
      deps.bus.emit("provider.updated", { flowId: input.flowId ?? null, status: input.status ?? null });
      return { ok: true as const };
    }),
});

export const listProviders = useCase({
  ...contract.listProviders,
  deps: ["providerCredentials"],
  run: (deps) =>
    deps.providerCredentials.listProviders().pipe(
      Effect.mapError(fromProviderError),
      Effect.map((providers) => ({ providers })),
    ),
});

export const createProvider = useCase({
  ...contract.createProvider,
  deps: ["providerCredentials", "enterpriseRepo", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const providerId = slugProviderId(input.providerId);
      if (!providerId) {
        return yield* new ControlPlaneError({
          code: "bad_request",
          message: "providerId must contain alphanumeric characters",
        });
      }
      const provider = yield* deps.providerCredentials
        .createProvider({
          providerId,
          displayName: input.displayName.trim() || providerId,
          protocol: input.protocol,
          ...(input.authMode ? { authMode: input.authMode } : {}),
          ...(input.apiKey ? { apiKey: input.apiKey } : {}),
          ...(input.binaryPath ? { binaryPath: input.binaryPath } : {}),
          ...(input.homePath ? { homePath: input.homePath } : {}),
          ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
          ...(input.defaultModel ? { defaultModel: input.defaultModel } : {}),
        })
        .pipe(Effect.mapError(fromProviderError));
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "provider.created",
        resourceType: "provider",
        resourceId: provider.providerId,
        detail: { protocol: provider.protocol, authMode: provider.authMode, hasApiKey: provider.hasApiKey },
      });
      deps.bus.emit("provider.updated", { providerId: provider.providerId });
      return { provider };
    }),
});

export const startProviderOAuth = useCase({
  ...contract.startProviderOAuth,
  deps: ["providerCredentials", "enterpriseRepo"],
  run: (deps, { providerId, authMethod }) =>
    Effect.gen(function* () {
      const flow = yield* deps.providerCredentials
        .startOAuthFlow(providerId, authMethod ?? "oauth")
        .pipe(Effect.mapError(fromProviderError));
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "provider.oauth_started",
        resourceType: "provider",
        resourceId: providerId,
        detail: { flowId: flow.flowId, authMethod: flow.authMethod },
      });
      return { flow };
    }),
});

export const getProviderOAuthFlow = useCase({
  ...contract.getProviderOAuthFlow,
  deps: ["providerCredentials"],
  run: (deps, { flowId }) =>
    Effect.gen(function* () {
      const flow = yield* deps.providerCredentials.getOAuthFlow(flowId).pipe(Effect.mapError(fromProviderError));
      if (!flow) return yield* flowNotFound();
      return { flow };
    }),
});

export const submitProviderOAuthCode = useCase({
  ...contract.submitProviderOAuthCode,
  deps: ["providerCredentials"],
  run: (deps, { flowId, code }) =>
    Effect.gen(function* () {
      const flow = yield* deps.providerCredentials
        .submitOAuthCode(flowId, code)
        .pipe(Effect.mapError(fromProviderError));
      if (!flow) return yield* flowNotFound();
      return { flow };
    }),
});

export const cancelProviderOAuth = useCase({
  ...contract.cancelProviderOAuth,
  deps: ["providerCredentials"],
  run: (deps, { flowId }) =>
    Effect.gen(function* () {
      const flow = yield* deps.providerCredentials.cancelOAuthFlow(flowId).pipe(Effect.mapError(fromProviderError));
      if (!flow) return yield* flowNotFound();
      return { flow };
    }),
});

export const clearProviderApiKey = useCase({
  ...contract.clearProviderApiKey,
  deps: ["providerCredentials", "enterpriseRepo", "bus"],
  run: (deps, { providerId }) =>
    Effect.gen(function* () {
      const provider = yield* deps.providerCredentials.clearApiKey(providerId).pipe(Effect.mapError(fromProviderError));
      if (!provider) return yield* providerNotFound();
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "provider.api_key_cleared",
        resourceType: "provider",
        resourceId: providerId,
        detail: { authMode: provider.authMode },
      });
      deps.bus.emit("provider.updated", { providerId });
      return { provider };
    }),
});

export const updateProvider = useCase({
  ...contract.updateProvider,
  deps: ["providerCredentials", "enterpriseRepo", "bus"],
  run: (deps, { providerId, ...changes }) =>
    Effect.gen(function* () {
      const provider = yield* deps.providerCredentials
        .updateProvider(providerId, changes)
        .pipe(Effect.mapError(fromProviderError));
      if (!provider) return yield* providerNotFound();
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "provider.updated",
        resourceType: "provider",
        resourceId: providerId,
        detail: {
          authMode: provider.authMode,
          hasApiKey: provider.hasApiKey,
          apiKeyUpdated: Boolean(changes.apiKey?.trim()),
        },
      });
      deps.bus.emit("provider.updated", { providerId });
      return { provider };
    }),
});

export const deleteProvider = useCase({
  ...contract.deleteProvider,
  deps: ["providerCredentials", "enterpriseRepo", "bus"],
  run: (deps, { providerId }) =>
    Effect.gen(function* () {
      const deleted = yield* deps.providerCredentials
        .deleteCustomProvider(providerId)
        .pipe(Effect.mapError(fromProviderError));
      if (!deleted) {
        return yield* new ControlPlaneError({
          code: "not_found",
          message: "Custom provider not found (built-in providers cannot be deleted)",
        });
      }
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "provider.deleted",
        resourceType: "provider",
        resourceId: providerId,
        detail: {},
      });
      deps.bus.emit("provider.updated", { providerId });
      return { ok: true as const };
    }),
});

export const providerUseCases = [
  resolveWorkerCredentials,
  pollOAuthFlows,
  reportOAuthProgress,
  listProviders,
  createProvider,
  startProviderOAuth,
  getProviderOAuthFlow,
  submitProviderOAuthCode,
  cancelProviderOAuth,
  clearProviderApiKey,
  updateProvider,
  deleteProvider,
] as const;
