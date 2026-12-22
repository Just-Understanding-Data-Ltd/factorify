import { Layer, Schema } from "effect";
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => () => api.listProviders()));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.createProvider));
}

export class UpdateProviderCommand extends Command.Service<UpdateProviderCommand>()("workbench/UpdateProvider", {
  args: {
    providerId: Schema.String,
    authMode: Schema.Literals(["oauth", "api_key"]),
    /** Only sent to replace the key: one that is set is never shown again. */
    apiKey: optStr,
    homePath: Schema.String,
    baseUrl: Schema.String,
    defaultModel: Schema.String,
  },
  success: ProviderResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ providerId, authMode, apiKey, homePath, baseUrl, defaultModel }) =>
    api.updateProvider(providerId, {
      authMode,
      apiKey,
      homePath: homePath.trim() || null,
      baseUrl: baseUrl.trim() || null,
      defaultModel: defaultModel.trim() || null,
    })));
}

export class ClearProviderKeyCommand extends Command.Service<ClearProviderKeyCommand>()("workbench/ClearProviderKey", {
  args: { providerId: Schema.String },
  success: ProviderResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ providerId }) => api.clearProviderApiKey(providerId)));
}

export class DeleteProviderCommand extends Command.Service<DeleteProviderCommand>()("workbench/DeleteProvider", {
  args: { providerId: Schema.String },
  success: ApiAckResponseSchema,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ providerId }) => api.deleteCustomProvider(providerId)));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ providerId, authMethod }) => api.startProviderOAuth(providerId, authMethod)));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ providerId, flowId, code }) => api.submitProviderOAuthCode(providerId, flowId, code)));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ providerId, flowId }) => api.cancelProviderOAuth(providerId, flowId)));
}

export const ProviderQueriesLayer = Layer.mergeAll(
  ProvidersListQuery.layer,
  CreateProviderCommand.layer,
  UpdateProviderCommand.layer,
  ClearProviderKeyCommand.layer,
  DeleteProviderCommand.layer,
  StartProviderOAuthCommand.layer,
  SubmitProviderOAuthCodeCommand.layer,
  CancelProviderOAuthCommand.layer,
);
