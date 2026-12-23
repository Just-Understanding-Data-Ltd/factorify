import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { DashboardTag, ProvidersTag } from "@wb/lib/tags";

export class ProvidersListQuery extends Query.Service<ProvidersListQuery>()("workbench/ProvidersList", {
  args: {},
  success: cp.providers.listProviders.output.fields.providers,
  error: WorkbenchApiError,
  staleTime: "3 seconds",
  tags: [ProvidersTag],
}) {
  static readonly layer = this.toLayer(() => Effect.map(api.ask(cp.providers.listProviders, {}), ({ providers }) => providers));
}

/** Agents run and sign in on the machines of these. What a worker says about itself refreshes the dashboard's tag. */
export class WorkersQuery extends Query.Service<WorkersQuery>()("workbench/ProvidersWorkers", {
  args: {},
  success: cp.workers.listWorkers.output.fields.workers,
  error: WorkbenchApiError,
  staleTime: "3 seconds",
  tags: [ProvidersTag, DashboardTag],
}) {
  static readonly layer = this.toLayer(() => Effect.map(api.ask(cp.workers.listWorkers, {}), ({ workers }) => workers));
}

export class CreateProviderCommand extends Command.Service<CreateProviderCommand>()("workbench/CreateProvider", {
  args: cp.providers.createProvider.input.fields,
  success: cp.providers.createProvider.output,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer((provider) => api.ask(cp.providers.createProvider, provider));
}

export class UpdateProviderCommand extends Command.Service<UpdateProviderCommand>()("workbench/UpdateProvider", {
  args: cp.providers.updateProvider.input.fields,
  success: cp.providers.updateProvider.output,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer((changes) => api.ask(cp.providers.updateProvider, changes));
}

export class ClearProviderKeyCommand extends Command.Service<ClearProviderKeyCommand>()("workbench/ClearProviderKey", {
  args: cp.providers.clearProviderApiKey.input.fields,
  success: cp.providers.clearProviderApiKey.output,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer((provider) => api.ask(cp.providers.clearProviderApiKey, provider));
}

export class DeleteProviderCommand extends Command.Service<DeleteProviderCommand>()("workbench/DeleteProvider", {
  args: cp.providers.deleteProvider.input.fields,
  success: cp.providers.deleteProvider.output,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer((provider) => api.ask(cp.providers.deleteProvider, provider));
}

export class StartProviderOAuthCommand extends Command.Service<StartProviderOAuthCommand>()("workbench/StartProviderOAuth", {
  args: cp.providers.startProviderOAuth.input.fields,
  success: cp.providers.startProviderOAuth.output,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer((provider) => api.ask(cp.providers.startProviderOAuth, provider));
}

export class SubmitProviderOAuthCodeCommand extends Command.Service<SubmitProviderOAuthCodeCommand>()("workbench/SubmitProviderOAuthCode", {
  args: cp.providers.submitProviderOAuthCode.input.fields,
  success: cp.providers.submitProviderOAuthCode.output,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer((code) => api.ask(cp.providers.submitProviderOAuthCode, code));
}

export class CancelProviderOAuthCommand extends Command.Service<CancelProviderOAuthCommand>()("workbench/CancelProviderOAuth", {
  args: cp.providers.cancelProviderOAuth.input.fields,
  success: cp.providers.cancelProviderOAuth.output,
  error: WorkbenchApiError,
  invalidates: () => [ProvidersTag],
}) {
  static readonly layer = this.toLayer((flow) => api.ask(cp.providers.cancelProviderOAuth, flow));
}

export const ProvidersQueriesLayer = Layer.mergeAll(
  ProvidersListQuery.layer,
  WorkersQuery.layer,
  CreateProviderCommand.layer,
  UpdateProviderCommand.layer,
  ClearProviderKeyCommand.layer,
  DeleteProviderCommand.layer,
  StartProviderOAuthCommand.layer,
  SubmitProviderOAuthCodeCommand.layer,
  CancelProviderOAuthCommand.layer,
);
