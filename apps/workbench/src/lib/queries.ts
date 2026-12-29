import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer, Schema } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { AnnotateTag, FactoriesTag, QueueTag, RefreshScope, tagsForRefreshScope, WorkflowsTag, WorkspacesTag } from "@wb/lib/tags";

/** For a command that asks for one use case: it takes and answers what that does, and what stands under the `stale` tags is read again. */
export const asking = <Fields extends Schema.Struct.Fields, Output extends Schema.Top>(
  { input, output }: { readonly input: Schema.Struct<Fields>; readonly output: Output },
  stale: ReadonlyArray<Query.Tag>,
) => ({ args: input.fields, success: output, error: WorkbenchApiError, invalidates: () => stale });

/** Deletes one. It is as gone when somebody else has deleted it meanwhile. */
export const untilGone = <A>(deletion: Effect.Effect<A, WorkbenchApiError>, gone: A) => Effect.catchIf(deletion, ({ status }) => status === 404, () => Effect.succeed(gone));

export class FactoriesQuery extends Query.Service<FactoriesQuery>()("workbench/Factories", {
  success: cp.factories.listFactories.output.fields.factories,
  error: WorkbenchApiError,
  staleTime: "1 minute",
  tags: [FactoriesTag],
}) {
  static readonly layer = this.toLayer(api.listFactories);
}

/** The workspaces that runs belong to. There are none where no run was put in one. */
export class WorkspacesQuery extends Query.Service<WorkspacesQuery>()("workbench/Workspaces", {
  success: cp.runTelemetry.listWorkspaces.output.fields.workspaces,
  error: WorkbenchApiError,
  staleTime: "1 minute",
  tags: [WorkflowsTag, QueueTag, AnnotateTag, WorkspacesTag],
}) {
  static readonly layer = this.toLayer(api.listWorkspaces);
}

export class RefreshTagsCommand extends Command.Service<RefreshTagsCommand>()("workbench/RefreshTags", {
  args: { scope: RefreshScope },
  success: Schema.Struct({ ok: Schema.Boolean }),
  error: Schema.Never,
  invalidates: (args) => tagsForRefreshScope(args.scope),
}) {
  static readonly layer = this.toLayer(() => Effect.succeed({ ok: true }));
}

export const refresh = (scope: RefreshScope) => RefreshTagsCommand.make({ scope }).pipe(Command.asNoop);

export const SharedQueriesLayer = Layer.mergeAll(
  FactoriesQuery.layer,
  WorkspacesQuery.layer,
  RefreshTagsCommand.layer,
);
