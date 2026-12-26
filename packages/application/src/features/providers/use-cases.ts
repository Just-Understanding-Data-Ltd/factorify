/**
 * Providers: the agent CLIs and API endpoints a worker runs stages with. An operator adds,
 * edits and removes providers and signs them in; plaintext keys never leave the control plane
 * except to a worker holding the bearer token. Every change is audited and announced on the bus.
 */
import type { PublicProviderView } from "@domains/agents";
import { reserveOf } from "@factorify/config";
import { Effect } from "effect";
import { type ControlPlaneDeps, refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";

const providerNotFound = () => refuse("not_found", "Provider not found");

/** The sign-in flow that was asked for, or that there is none. */
const flowFound = (asked: ReturnType<ControlPlaneDeps["providerCredentials"]["getOAuthFlow"]>) =>
  Effect.flatMap(asked, (flow) => (flow ? Effect.succeed({ flow }) : refuse("not_found", "OAuth flow not found")));

/** Audit and announce what an operator did to a provider. */
const changed = (deps: Pick<ControlPlaneDeps, "auditLog" | "bus">, action: "created" | "updated" | "deleted" | "api_key_cleared" | "reserve_set", providerId: string, detail: object = {}) =>
  Effect.map(deps.auditLog.record({ actor: "operator", action: `provider.${action}`, resourceType: "provider", resourceId: providerId, detail }), () =>
    deps.bus.emit("provider.updated", { providerId }),
  );

/** The provider as operators and workers see it, with what config.toml says of it. */
const shown = ({ configStore }: Pick<ControlPlaneDeps, "configStore">, provider: PublicProviderView) => ({
  ...provider,
  reserve: reserveOf(configStore.getConfig(), provider.providerId),
});

/** Its block in config.toml only says what differs, so a provider is added or removed also when the file cannot be written. */
const noted = (writing: ReturnType<ControlPlaneDeps["configStore"]["addProviderToToml"]>) =>
  Effect.catch(writing, ({ message }) => Effect.logWarning(message));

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
  run: (deps, { providerId }) => deps.providerCredentials.resolveForWorker(providerId),
});

export const pollOAuthFlows = useCase({
  ...contract.pollOAuthFlows,
  deps: ["providerCredentials"],
  run: (deps, { workerId }) => deps.providerCredentials.pollOAuthFlowsForWorker(workerId),
});

export const reportOAuthProgress = useCase({
  ...contract.reportOAuthProgress,
  deps: ["providerCredentials", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      yield* deps.providerCredentials.updateOAuthFlowFromWorker(input);
      deps.bus.emit("provider.updated", { flowId: input.flowId ?? null, status: input.status ?? null });
      return { ok: true as const };
    }),
});

export const listProviders = useCase({
  ...contract.listProviders,
  deps: ["providerCredentials", "configStore"],
  run: (deps) =>
    deps.providerCredentials.listProviders().pipe(Effect.map((providers) => ({ providers: providers.map((provider) => shown(deps, provider)) }))),
});

export const createProvider = useCase({
  ...contract.createProvider,
  deps: ["providerCredentials", "configStore", "auditLog", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const providerId = slugProviderId(input.providerId);
      if (!providerId) {
        return yield* refuse("bad_request", "providerId must contain alphanumeric characters");
      }
      const provider = yield* deps.providerCredentials.createProvider({ ...input, providerId, displayName: input.displayName.trim() || providerId });
      yield* noted(deps.configStore.addProviderToToml(providerId));
      const { protocol, authMode, hasApiKey } = provider;
      yield* changed(deps, "created", providerId, { protocol, authMode, hasApiKey });
      return { provider: shown(deps, provider) };
    }),
});

export const startProviderOAuth = useCase({
  ...contract.startProviderOAuth,
  deps: ["providerCredentials", "auditLog"],
  run: (deps, { providerId, authMethod, workerId }) =>
    Effect.gen(function* () {
      const flow = yield* deps.providerCredentials.startOAuthFlow(providerId, authMethod ?? "oauth", workerId);
      yield* deps.auditLog.record({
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
  run: (deps, { flowId }) => flowFound(deps.providerCredentials.getOAuthFlow(flowId)),
});

export const submitProviderOAuthCode = useCase({
  ...contract.submitProviderOAuthCode,
  deps: ["providerCredentials"],
  run: (deps, { flowId, code }) => flowFound(deps.providerCredentials.submitOAuthCode(flowId, code)),
});

export const cancelProviderOAuth = useCase({
  ...contract.cancelProviderOAuth,
  deps: ["providerCredentials"],
  run: (deps, { flowId }) => flowFound(deps.providerCredentials.cancelOAuthFlow(flowId)),
});

export const clearProviderApiKey = useCase({
  ...contract.clearProviderApiKey,
  deps: ["providerCredentials", "configStore", "auditLog", "bus"],
  run: (deps, { providerId }) =>
    Effect.gen(function* () {
      const provider = yield* deps.providerCredentials.clearApiKey(providerId);
      if (!provider) return yield* providerNotFound();
      yield* changed(deps, "api_key_cleared", providerId, { authMode: provider.authMode });
      return { provider: shown(deps, provider) };
    }),
});

export const updateProvider = useCase({
  ...contract.updateProvider,
  deps: ["providerCredentials", "configStore", "auditLog", "bus"],
  run: (deps, { providerId, reserveFloorPct, stopAtReserve, ...changes }) =>
    Effect.gen(function* () {
      const provider = yield* deps.providerCredentials.updateProvider(providerId, changes);
      if (!provider) return yield* providerNotFound();
      const { authMode, hasApiKey } = provider;
      yield* changed(deps, "updated", providerId, { authMode, hasApiKey, apiKeyUpdated: Boolean(changes.apiKey?.trim()) });
      if (reserveFloorPct !== undefined || stopAtReserve !== undefined) {
        const reserve = { ...(reserveFloorPct === undefined ? {} : { reserveFloorPct }), ...(stopAtReserve === undefined ? {} : { stopAtReserve }) };
        yield* deps.configStore.setProviderReserve(providerId, reserve);
        yield* changed(deps, "reserve_set", providerId, reserve);
      }
      return { provider: shown(deps, provider) };
    }),
});

export const deleteProvider = useCase({
  ...contract.deleteProvider,
  deps: ["providerCredentials", "configStore", "auditLog", "bus"],
  run: (deps, { providerId }) =>
    Effect.gen(function* () {
      const deleted = yield* deps.providerCredentials.deleteCustomProvider(providerId);
      if (!deleted) {
        return yield* refuse("not_found", "Custom provider not found (built-in providers cannot be deleted)");
      }
      yield* noted(deps.configStore.removeProviderFromToml(providerId));
      yield* changed(deps, "deleted", providerId);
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
