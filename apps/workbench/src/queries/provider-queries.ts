import { Effect, Schema } from "effect";
import { Command, Query } from "effect/ui";
import { WorkbenchApiError } from "@wb/domain/errors";
import {
  ApiAckResponseSchema,
  ProviderCredentialViewSchema,
  ProviderOAuthFlowResponseSchema,
  ProviderResponseSchema,
} from "@wb/domain/types";
import { ControlPlaneClient } from "@wb/lib/api-client";
import { ProvidersTag } from "./tags";
import { optStr } from "@wb/domain/field-schemas";

export class ProvidersListQuery extends Query.Service<ProvidersListQuery>()("workbench/ProvidersList", {
  args: {},
  success: Schema.Array(ProviderCredentialViewSchema),
  error: WorkbenchApiError,
  staleTime: "3 seconds",
  tags: [ProvidersTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return () => api.listProviders();
    }),
  );
}

export class CreateProviderCommand extends Command.Service<CreateProviderCommand>()("workbench/CreateProvider", {
  args: {
    providerId: Schema.String,
    displayName: Schema.String,
    protocol: Schema.String,
    authMode: Schema.Literals(["oauth", "api_key"]),
    apiKey: optStr,
    homePath: optStr,
    baseUrl: optStr,
    defaultModel: optStr,
  },
  success: ProviderResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.createProvider({
          providerId: args.providerId,
          displayName: args.displayName,
          protocol: args.protocol,
          authMode: args.authMode,
          ...(args.apiKey?.trim() ? { apiKey: args.apiKey.trim() } : {}),
          ...(args.homePath?.trim() ? { homePath: args.homePath.trim() } : {}),
          ...(args.baseUrl?.trim() ? { baseUrl: args.baseUrl.trim() } : {}),
          ...(args.defaultModel?.trim() ? { defaultModel: args.defaultModel.trim() } : {}),
        });
    }),
  );
}

export class UpdateProviderCommand extends Command.Service<UpdateProviderCommand>()("workbench/UpdateProvider", {
  args: {
    providerId: Schema.String,
    displayName: optStr,
    enabled: Schema.optional(Schema.Boolean),
    authMode: Schema.optional(Schema.Literals(["oauth", "api_key"])),
    apiKey: optStr,
    homePath: optStr,
    baseUrl: optStr,
    defaultModel: optStr,
  },
  success: ProviderResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.updateProvider(args.providerId, {
          ...(args.displayName !== undefined ? { displayName: args.displayName } : {}),
          ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
          ...(args.authMode !== undefined ? { authMode: args.authMode } : {}),
          ...(args.apiKey?.trim() ? { apiKey: args.apiKey.trim() } : {}),
          ...(args.homePath !== undefined ? { homePath: args.homePath.trim() || null } : {}),
          ...(args.baseUrl !== undefined ? { baseUrl: args.baseUrl.trim() || null } : {}),
          ...(args.defaultModel !== undefined ? { defaultModel: args.defaultModel.trim() || null } : {}),
        });
    }),
  );
}

export class ClearProviderKeyCommand extends Command.Service<ClearProviderKeyCommand>()("workbench/ClearProviderKey", {
  args: { providerId: Schema.String },
  success: ProviderResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ providerId }) => api.clearProviderApiKey(providerId);
    }),
  );
}

export class DeleteProviderCommand extends Command.Service<DeleteProviderCommand>()("workbench/DeleteProvider", {
  args: { providerId: Schema.String },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ providerId }) => api.deleteCustomProvider(providerId);
    }),
  );
}

export class StartProviderOAuthCommand extends Command.Service<StartProviderOAuthCommand>()(
  "workbench/StartProviderOAuth",
  {
    args: { providerId: Schema.String, authMethod: optStr },
    success: ProviderOAuthFlowResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [ProvidersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ providerId, authMethod }) => api.startProviderOAuth(providerId, authMethod);
    }),
  );
}

export class SubmitProviderOAuthCodeCommand extends Command.Service<SubmitProviderOAuthCodeCommand>()(
  "workbench/SubmitProviderOAuthCode",
  {
    args: { providerId: Schema.String, flowId: Schema.String, code: Schema.String },
    success: ProviderOAuthFlowResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [ProvidersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ providerId, flowId, code }) => api.submitProviderOAuthCode(providerId, flowId, code);
    }),
  );
}

export class CancelProviderOAuthCommand extends Command.Service<CancelProviderOAuthCommand>()(
  "workbench/CancelProviderOAuth",
  {
    args: { providerId: Schema.String, flowId: Schema.String },
    success: ProviderOAuthFlowResponseSchema,
    error: WorkbenchApiError,
    invalidates: () => [ProvidersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ providerId, flowId }) => api.cancelProviderOAuth(providerId, flowId);
    }),
  );
}
