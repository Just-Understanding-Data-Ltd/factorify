/**
 * Workflow views on the control-plane SQLite database: the layout an operator chose for a
 * factory's workflow detail page, or the default layout when there is none.
 */
import { eq } from "drizzle-orm";
import { Data, Effect, Option, Schema } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { workflowViews } from "./schema.control-plane";
import {
  defaultWorkflowDetailViewConfig,
  WorkflowDetailViewConfigSchema,
  type WorkflowDetailViewConfig,
} from "./workflow-view";

export class WorkflowViewError extends Data.TaggedError("WorkflowViewError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

const decodeStoredView = Schema.decodeUnknownOption(Schema.fromJsonString(WorkflowDetailViewConfigSchema));

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, WorkflowViewError> =>
  Effect.try({
    try: body,
    catch: (err) => new WorkflowViewError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/** The workflow views service on the control-plane database. */
export const makeWorkflowViews = (db: ControlPlaneSqlite) => ({
  /** The factory's saved layout; the default when it has none or the stored one no longer decodes. */
  get: (factoryId: string): Effect.Effect<WorkflowDetailViewConfig, WorkflowViewError> =>
    attempt("get", () =>
      db.select({ config_json: workflowViews.config_json }).from(workflowViews).where(eq(workflowViews.factory_id, factoryId)).get(),
    ).pipe(
      Effect.map((row) =>
        Option.getOrElse(
          row ? decodeStoredView(row.config_json) : Option.none(),
          () => defaultWorkflowDetailViewConfig(factoryId),
        ),
      ),
    ),

  save: (factoryId: string, config: WorkflowDetailViewConfig): Effect.Effect<void, WorkflowViewError> =>
    attempt("run", () => {
      const row = { config_json: JSON.stringify({ ...config, factoryId }), updated_at: new Date().toISOString() };
      db.insert(workflowViews)
        .values({ factory_id: factoryId, ...row })
        .onConflictDoUpdate({ target: workflowViews.factory_id, set: row })
        .run();
    }),

  /** Forget the factory's saved layout and return the default. */
  reset: (factoryId: string): Effect.Effect<WorkflowDetailViewConfig, WorkflowViewError> =>
    attempt("run", () => {
      db.delete(workflowViews).where(eq(workflowViews.factory_id, factoryId)).run();
      return defaultWorkflowDetailViewConfig(factoryId);
    }),
});

export type WorkflowViews = ReturnType<typeof makeWorkflowViews>;
