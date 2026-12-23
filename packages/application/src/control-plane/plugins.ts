import { Effect, Option, Result, Schema } from "effect";
import type { PublicProviderView } from "@factorify/agents";
import { applyVerticalAnnotationView } from "@factorify/annotations";
import { type Improve, ImproveSchema, type RewardFormula, RewardFormulaSchema } from "@factorify/sdk/factory-settings";
import { checkArmAgents } from "./arm-agents";
import { isJsonObject, parseJsonObject } from "@factorify/runtime";
import {
  AnnotationViewConfigSchema,
  ControlPlaneError,
  VerticalArmSpecSchema,
  VerticalFactoryCoreSchema,
  VerticalRubricSpecSchema,
  type FactorifyVerticalPlugin,
  type VerticalFactorySpec,
} from "./schemas";
import { importPluginFiles } from "./plugin-files";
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
const decodeReward = Schema.decodeUnknownResult(RewardFormulaSchema);
const decodeRubric = Schema.decodeUnknownOption(VerticalRubricSpecSchema);
const decodeArm = Schema.decodeUnknownOption(VerticalArmSpecSchema);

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

/**
 * A workflow is code; only its name and version are data, so only those take part in the check below.
 * Earlier versions are for workers: each run here says which version it carries out.
 */
const workflowAsRef = (key: string, value: object | string | number | boolean | null | undefined) =>
  key === "previousWorkflows" ? undefined : key === "workflow" && value instanceof Object && "name" in value && "version" in value
    ? { name: value.name, version: value.version }
    : value;

const decodeImprove = Schema.decodeUnknownResult(ImproveSchema);

/** What a factory's `improve` holds, or why it cannot be used. */
const readImprove = (
  given: Schema.Json,
  agents: VerticalFactorySpec["agents"] = [],
  reward?: RewardFormula,
): Result.Result<Improve, string> => {
  const improve = decodeImprove(given);
  if (Result.isFailure(improve)) {
    return Result.fail(`has an invalid improve (${improve.failure.message})`);
  }
  const unknown = improve.success.agents.filter((name) => !agents.some((agent) => agent.name === name));
  if (unknown.length > 0) {
    const known = agents.map(({ name }) => name).join(", ") || "none";
    return Result.fail(`has an improve that names "${unknown.join('", "')}", which it does not declare. Its agents: ${known}`);
  }
  if (improve.success.learnFrom !== undefined && (!reward || reward.metrics.length === 0)) {
    return Result.fail("has improve.learnFrom set to learn from reward, but its reward has no metrics");
  }
  return Result.succeed(improve.success);
};

/**
 * Vertical modules are imported code, so their shape is checked here, item by item. A vertical
 * is plain data, so it is checked through JSON. A broken item is skipped with a warning naming
 * it, a malformed annotation view falls back to the default view, and a reward that makes no sense to
 * the run's score, so one typo never hides a whole vertical or stores what cannot be used.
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
      Option.map(decodeFactory(item), (core): VerticalFactorySpec => {
        /** A setting the factory may opt in to; a wrong one is left out with a warning. */
        const optIn = <A>(key: string, read: (given: Schema.Json) => Result.Result<A, string>, otherwise: string): A | undefined => {
          const given = jsonField(item, key);
          if (given === undefined) return undefined;
          return Result.match(read(given), {
            onFailure: (why) => {
              warnings.push(`${source}: factory ${core.id} ${why}; ${otherwise}`);
              return undefined;
            },
            onSuccess: (value) => value,
          });
        };
        const reward = optIn("reward", (given) => Result.mapError(decodeReward(given), ({ message }) => `has an invalid reward (${message})`), "its arms earn by score alone");
        const improve = optIn("improve", (given) => readImprove(given, core.agents, reward), "nothing will propose improvements to it");
        const factory = { ...core, ...(improve ? { improve } : {}), ...(reward ? { reward } : {}) };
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
    (item, index) =>
      jsonField(item, "workflow") === undefined
        ? `${source}: factory ${itemId(item, index)} has no workflow, so nothing could carry out its runs, and was skipped`
        : `${source}: factory ${itemId(item, index)} is not a valid factory and was skipped`,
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

/** Write a plugin's rubrics, factories and arms. Joins the caller's transaction. */
export const writeVerticalPlugin = (db: SqliteDb, plugin: FactorifyVerticalPlugin): { readonly pluginId: string; readonly factoriesCount: number } => {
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
        `INSERT INTO factories (id, name, version, output_type, default_rubric_id, approval_mode, auto_approve_min_score, plugin_id, workflow_name, workflow_version, agents_json, reward_json, improve_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           version = excluded.version,
           output_type = excluded.output_type,
           default_rubric_id = excluded.default_rubric_id,
           approval_mode = excluded.approval_mode,
           auto_approve_min_score = excluded.auto_approve_min_score,
           plugin_id = excluded.plugin_id,
           workflow_name = excluded.workflow_name,
           workflow_version = excluded.workflow_version,
           agents_json = excluded.agents_json,
           reward_json = excluded.reward_json,
           improve_json = excluded.improve_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        f.id,
        f.name,
        f.version,
        f.outputType,
        f.defaultRubricId,
        f.approvalMode,
        f.autoApproveMinScore ?? null,
        plugin.id,
        f.workflow.name,
        f.workflow.version,
        JSON.stringify(f.agents ?? []),
        f.reward ? JSON.stringify(f.reward) : null,
        f.improve ? JSON.stringify(f.improve) : null,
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
};

export const registerVerticalPlugin = (db: SqliteDb, plugin: FactorifyVerticalPlugin): Effect.Effect<ReturnType<typeof writeVerticalPlugin>, ControlPlaneError> => {
  for (const f of plugin.factories) {
    if (f.improve !== undefined) {
      const checked = Schema.decodeUnknownResult(ImproveSchema)(f.improve);
      if (Result.isFailure(checked)) {
        return Effect.fail(new ControlPlaneError({ code: "bad_request", message: `Factory "${f.id}" has an invalid improve (${checked.failure.message})` }));
      }
      if (checked.success.learnFrom !== undefined && (!f.reward || f.reward.metrics.length === 0)) {
        return Effect.fail(
          new ControlPlaneError({
            code: "bad_request",
            message: `Factory "${f.id}" sets improve.learnFrom to learn from reward, but its reward has no metrics`,
          }),
        );
      }
    }
  }
  return db.withImmediateTx(() => writeVerticalPlugin(db, plugin));
};

interface LoadedVerticalPlugin {
  readonly pluginId: string;
  readonly factoriesCount: number;
  readonly warnings: ReadonlyArray<string>;
}

/** The plugin without the arms that its factories' agents cannot run with, each named in a warning. */
const withoutUnusableArms = (
  source: string,
  plugin: FactorifyVerticalPlugin,
  providers: ReadonlyArray<PublicProviderView>,
): Effect.Effect<{ readonly plugin: FactorifyVerticalPlugin; readonly warnings: ReadonlyArray<string> }> =>
  Effect.gen(function* () {
    const warnings: Array<string> = [];
    const arms = yield* Effect.filter(plugin.arms, (arm) => {
      const factory = plugin.factories.find(({ id }) => id === arm.factoryId);
      if (!factory?.workflow) return Effect.succeed(true);
      const config = parseJsonObject(arm.configJson);
      return checkArmAgents(factory.agents ?? [], config, providers).pipe(
        Effect.match({
          onSuccess: () => true,
          onFailure: (why) => {
            warnings.push(`${source}: arm ${arm.id} was skipped: ${why}`);
            return false;
          },
        }),
      );
    });
    return { plugin: { ...plugin, arms }, warnings };
  });

/** `providers` says which models and settings each provider offers, to check the arms with. */
export const loadVerticalPluginsFromDir = (
  db: SqliteDb,
  verticalsDir: string,
  providers: ReadonlyArray<PublicProviderView> = [],
): Effect.Effect<ReadonlyArray<LoadedVerticalPlugin>, ControlPlaneError> =>
  Effect.gen(function* () {
    const loaded: Array<LoadedVerticalPlugin> = [];
    for (const { source, exported, problem } of yield* importPluginFiles(verticalsDir)) {
      if (problem !== undefined) {
        yield* Effect.logError(problem);
        continue;
      }
      const checked = checkVerticalPlugin(source, exported);
      const usable = checked.plugin ? yield* withoutUnusableArms(source, checked.plugin, providers) : undefined;
      const warnings = [...checked.warnings, ...(usable?.warnings ?? [])];
      for (const warning of warnings) yield* Effect.logWarning(warning);
      if (usable) loaded.push({ ...(yield* registerVerticalPlugin(db, usable.plugin)), warnings });
    }
    return loaded;
  });
