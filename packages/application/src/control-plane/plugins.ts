import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Option, Schema } from "effect";
import { applyVerticalAnnotationView } from "@tx-agent-kit/annotations";
import {
  AnnotationViewConfigSchema,
  ControlPlaneError,
  VerticalArmSpecSchema,
  VerticalFactoryCoreSchema,
  VerticalRubricSpecSchema,
  type FactorifyVerticalPlugin,
  type VerticalFactorySpec,
} from "./schemas";
import { factoryStagePlan } from "@tx-agent-kit/factories";
import type { SqliteDb } from "./db/sqlite";

const PluginHeaderSchema = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    version: Schema.String,
    factories: Schema.Array(Schema.Json),
    rubrics: Schema.Array(Schema.Json),
    arms: Schema.Array(Schema.Json),
  }),
);
const decodeHeader = Schema.decodeUnknownOption(PluginHeaderSchema);
const decodeFactory = Schema.decodeUnknownOption(VerticalFactoryCoreSchema);
const decodeView = Schema.decodeUnknownOption(AnnotationViewConfigSchema);
const decodeRubric = Schema.decodeUnknownOption(VerticalRubricSpecSchema);
const decodeArm = Schema.decodeUnknownOption(VerticalArmSpecSchema);

// Array.isArray does not narrow a readonly JSON array, so this guard states the result.
const isJsonObject = (item: Schema.Json): item is Schema.JsonObject =>
  typeof item === "object" && item !== null && !Array.isArray(item);

const jsonField = (item: Schema.Json, key: string): Schema.Json | undefined =>
  isJsonObject(item) ? item[key] : undefined;

const itemId = (item: Schema.Json, index: number): string => {
  const id = jsonField(item, "id");
  return typeof id === "string" ? id : `#${index}`;
};

/** Keep the items that decode; name each one that does not. */
const decodeItems = <A>(
  items: ReadonlyArray<Schema.Json>,
  decode: (item: Schema.Json) => Option.Option<A>,
  describe: (item: Schema.Json, index: number) => string,
  warnings: Array<string>,
): ReadonlyArray<A> =>
  items.flatMap((item, index) =>
    Option.match(decode(item), {
      onNone: () => {
        warnings.push(describe(item, index));
        return [];
      },
      onSome: (value) => [value],
    }),
  );

/** A workflow is code; only its name and version are data, so only those take part in the check below. */
const workflowAsRef = (key: string, value: object | string | number | boolean | null | undefined) =>
  key === "workflow" && value instanceof Object && "name" in value && "version" in value
    ? { name: value.name, version: value.version }
    : value;

/**
 * Vertical modules are imported code, so their shape is checked here, item by item. A vertical
 * is plain data, so it is checked through JSON. A broken item is skipped with a warning naming
 * it, and a malformed annotation view falls back to the default view, so one typo never hides a
 * whole vertical or stores a view the UI cannot use.
 */
export const checkVerticalPlugin = (
  source: string,
  candidate: object | undefined,
): { readonly plugin: FactorifyVerticalPlugin | null; readonly warnings: ReadonlyArray<string> } => {
  const header = decodeHeader(JSON.stringify(candidate ?? null, workflowAsRef));
  if (Option.isNone(header)) {
    return {
      plugin: null,
      warnings: [`${source}: export a plugin with id, name, version, factories, rubrics and arms`],
    };
  }
  const { id, name, version, factories, rubrics, arms } = header.value;
  const warnings: Array<string> = [];
  const checkedFactories = decodeItems(
    factories,
    (item) =>
      Option.map(decodeFactory(item), (factory): VerticalFactorySpec => {
        const plan = factoryStagePlan(factory.stagesJson ?? "[]");
        if (plan.kind === "invalid") {
          warnings.push(`${source}: factory ${factory.id} cannot run its stages, so its runs will fail: ${plan.message}`);
        }
        const view = jsonField(item, "defaultAnnotationView");
        if (view === undefined) return factory;
        return Option.match(decodeView(view), {
          onNone: () => {
            warnings.push(
              `${source}: factory ${factory.id} has an invalid defaultAnnotationView (check its brackets: a factory may be nested inside it); using the default view`,
            );
            return factory;
          },
          onSome: (defaultAnnotationView) => ({ ...factory, defaultAnnotationView }),
        });
      }),
    (item, index) => `${source}: factory ${itemId(item, index)} is not a valid factory and was skipped`,
    warnings,
  );
  const checkedRubrics = decodeItems(
    rubrics,
    decodeRubric,
    (item, index) => `${source}: rubric ${itemId(item, index)} is not a valid rubric and was skipped`,
    warnings,
  );
  const checkedArms = decodeItems(
    arms,
    decodeArm,
    (item, index) => `${source}: arm ${itemId(item, index)} is not a valid arm and was skipped`,
    warnings,
  );
  return {
    plugin: { id, name, version, factories: checkedFactories, rubrics: checkedRubrics, arms: checkedArms },
    warnings,
  };
};

export const registerVerticalPlugin = (
  db: SqliteDb,
  plugin: FactorifyVerticalPlugin,
): Effect.Effect<{ readonly pluginId: string; readonly factoriesCount: number }, ControlPlaneError> =>
  db.withImmediateTx(() => {
    const ts = new Date().toISOString();
    for (const r of plugin.rubrics) {
      db.raw
        .prepare(
          `INSERT INTO rubrics (id, name, version, pass_threshold, criteria_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             version = excluded.version,
             pass_threshold = excluded.pass_threshold,
             criteria_json = excluded.criteria_json,
             updated_at = excluded.updated_at`,
        )
        .run(r.id, r.name, r.version, r.passThreshold, r.criteriaJson, ts);
    }

    for (const f of plugin.factories) {
      db.raw
        .prepare(
          `INSERT INTO factories (id, name, version, output_type, stages_json, default_rubric_id, approval_mode, auto_approve_min_score, plugin_id, workflow_name, workflow_version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             version = excluded.version,
             output_type = excluded.output_type,
             stages_json = excluded.stages_json,
             default_rubric_id = excluded.default_rubric_id,
             approval_mode = excluded.approval_mode,
             auto_approve_min_score = excluded.auto_approve_min_score,
             plugin_id = excluded.plugin_id,
             workflow_name = excluded.workflow_name,
             workflow_version = excluded.workflow_version,
             updated_at = excluded.updated_at`,
        )
        .run(
          f.id,
          f.name,
          f.version,
          f.outputType,
          f.stagesJson ?? "[]",
          f.defaultRubricId,
          f.approvalMode,
          f.autoApproveMinScore ?? 88,
          plugin.id,
          f.workflow?.name ?? null,
          f.workflow?.version ?? null,
          ts,
        );
      applyVerticalAnnotationView(db.orm, { factoryId: f.id, view: f.defaultAnnotationView, at: ts });
    }

    for (const arm of plugin.arms) {
      db.raw
        .prepare(
          `INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        )
        .run(arm.id, arm.factoryId, arm.slug, arm.status, arm.configJson, ts);
    }

    return { pluginId: plugin.id, factoriesCount: plugin.factories.length };
  });

export interface LoadedVerticalPlugin {
  readonly pluginId: string;
  readonly factoriesCount: number;
  readonly warnings: ReadonlyArray<string>;
}

export const loadVerticalPluginsFromDir = (
  db: SqliteDb,
  verticalsDir: string,
): Effect.Effect<ReadonlyArray<LoadedVerticalPlugin>, ControlPlaneError> =>
  Effect.gen(function* () {
    const absDir = resolve(verticalsDir);
    if (!existsSync(absDir)) return [];
    // A linked worktree links to the main checkout's private verticals instead of copying them.
    const entries = readdirSync(absDir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink());
    const loaded: Array<LoadedVerticalPlugin> = [];
    for (const entry of entries) {
      const candidates = [join(absDir, entry.name, "index.ts"), join(absDir, entry.name, "index.mjs")];
      const entryFile = candidates.find((p) => existsSync(p));
      if (!entryFile) continue;
      const mod = yield* Effect.tryPromise({
        // A module namespace is always an object; its exports are checked below.
        try: (): Promise<object> => import(pathToFileURL(entryFile).href),
        catch: (err) =>
          new ControlPlaneError({
            code: "external_error",
            message: `Failed to load vertical plugin ${entry.name}: ${err instanceof Error ? err.message : String(err)}`,
          }),
      }).pipe(
        // One vertical that fails to import (a syntax error, a missing dependency) is skipped and
        // logged, like a shape-broken one, so it cannot stop the control plane or the other verticals.
        Effect.catch((err) => Effect.as(Effect.logError(err.message), undefined)),
      );
      if (!mod) continue;
      const exported = ("plugin" in mod ? mod.plugin : undefined) ?? ("default" in mod ? mod.default : undefined);
      const checked = checkVerticalPlugin(
        `verticals/${entry.name}`,
        typeof exported === "object" && exported !== null ? exported : undefined,
      );
      for (const warning of checked.warnings) {
        yield* Effect.logWarning(warning);
      }
      if (checked.plugin) {
        const res = yield* registerVerticalPlugin(db, checked.plugin);
        loaded.push({ ...res, warnings: checked.warnings });
      }
    }
    return loaded;
  });
