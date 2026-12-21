/**
 * Annotation views on the control-plane SQLite database: the live layout of each factory's
 * annotation screen, and the layout its vertical last supplied, which Reset restores.
 */
import { eq } from "drizzle-orm";
import { Data, Effect, Option, Schema } from "effect";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { type AnnotationViewConfig, AnnotationViewConfigSchema, defaultAnnotationViewConfig } from "./annotation-view";
import { annotationViews } from "./schema.control-plane";

export class AnnotationViewError extends Data.TaggedError("AnnotationViewError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

const decodeStoredView = Schema.decodeUnknownOption(Schema.fromJsonString(AnnotationViewConfigSchema));

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, AnnotationViewError> =>
  Effect.try({
    try: body,
    catch: (err) => new AnnotationViewError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/**
 * Store the view a factory's vertical supplies (the generic default when it supplies none). The
 * live view follows the vertical's until an operator edits it: a live view still equal to what the
 * vertical last supplied (or, for rows from before that was recorded, the generic default) is
 * replaced; an edited one is kept. Joins the caller's transaction.
 */
export const applyVerticalAnnotationView = (
  db: ControlPlaneSqlite,
  params: { readonly factoryId: string; readonly view: AnnotationViewConfig | undefined; readonly at: string },
): void => {
  const viewJson = JSON.stringify(params.view ?? defaultAnnotationViewConfig(params.factoryId));
  const stored = db
    .select({ config_json: annotationViews.config_json, plugin_config_json: annotationViews.plugin_config_json })
    .from(annotationViews)
    .where(eq(annotationViews.factory_id, params.factoryId))
    .get();
  if (!stored) {
    db.insert(annotationViews)
      .values({ factory_id: params.factoryId, config_json: viewJson, plugin_config_json: viewJson, updated_at: params.at })
      .run();
    return;
  }
  const unedited =
    stored.config_json === stored.plugin_config_json ||
    (stored.plugin_config_json === null &&
      stored.config_json === JSON.stringify(defaultAnnotationViewConfig(params.factoryId)));
  db.update(annotationViews)
    .set({ plugin_config_json: viewJson, ...(unedited ? { config_json: viewJson, updated_at: params.at } : {}) })
    .where(eq(annotationViews.factory_id, params.factoryId))
    .run();
};

/** The annotation views service on the control-plane database. */
export const makeAnnotationViews = (db: ControlPlaneSqlite) => ({
  /** The factory's live layout; the generic default when it has none or the stored one no longer decodes. */
  get: (factoryId: string): Effect.Effect<AnnotationViewConfig, AnnotationViewError> =>
    attempt("get", () =>
      db
        .select({ config_json: annotationViews.config_json })
        .from(annotationViews)
        .where(eq(annotationViews.factory_id, factoryId))
        .get(),
    ).pipe(
      Effect.map((row) =>
        Option.getOrElse(row ? decodeStoredView(row.config_json) : Option.none(), () =>
          defaultAnnotationViewConfig(factoryId),
        ),
      ),
    ),

  /** Save an operator's layout as the live one. The vertical's layout stays, for Reset. */
  save: (factoryId: string, config: AnnotationViewConfig): Effect.Effect<void, AnnotationViewError> =>
    attempt("run", () => {
      const row = { config_json: JSON.stringify({ ...config, factoryId }), updated_at: new Date().toISOString() };
      db.insert(annotationViews)
        .values({ factory_id: factoryId, ...row })
        .onConflictDoUpdate({ target: annotationViews.factory_id, set: row })
        .run();
    }),

  /**
   * Restore the view the factory's vertical supplied, or the generic default when it supplied none
   * (or what it stored no longer decodes).
   */
  reset: (factoryId: string): Effect.Effect<AnnotationViewConfig, AnnotationViewError> =>
    attempt("tx", () =>
      db.transaction(
        (tx) => {
          const row = tx
            .select({ plugin_config_json: annotationViews.plugin_config_json })
            .from(annotationViews)
            .where(eq(annotationViews.factory_id, factoryId))
            .get();
          const verticalJson = row?.plugin_config_json;
          const vertical = verticalJson ? decodeStoredView(verticalJson) : Option.none();
          if (verticalJson && Option.isSome(vertical)) {
            tx.update(annotationViews)
              .set({ config_json: verticalJson, updated_at: new Date().toISOString() })
              .where(eq(annotationViews.factory_id, factoryId))
              .run();
            return vertical.value;
          }
          tx.delete(annotationViews).where(eq(annotationViews.factory_id, factoryId)).run();
          return defaultAnnotationViewConfig(factoryId);
        },
        { behavior: "immediate" },
      ),
    ),
});

export type AnnotationViews = ReturnType<typeof makeAnnotationViews>;
