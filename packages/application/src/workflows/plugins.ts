import { Effect, Option, Result, Schema, Struct } from "effect";
import type { PublicProviderView } from "@domains/agents";
import { applyVerticalReviewSettings } from "@domains/annotations";
import { addArm, armMisfit, findArmFactoryId, makeArms, reservedNames, settingNames, strayNames } from "@domains/bandit-arms";
import { upsertFactory } from "@domains/factories";
import { upsertRubric } from "@domains/rubrics";
import {
  type FactorifyVerticalPlugin,
  type Improve,
  ImproveSchema,
  measuredLearning,
  type RewardFormula,
  RewardFormulaSchema,
  sharedId,
  SupervisorSchema,
  type SupervisorSettings,
  UnitSchema,
  VerticalArmSpecSchema,
  VerticalFactoryCoreSchema,
  type VerticalFactorySpec,
  VerticalRubricSpecSchema,
} from "@factorify/sdk/factory-settings";
import { ReviewSettingsSchema, WorkflowSchemasSchema } from "@factorify/sdk/protocol";
import { choicesSetBy } from "@factorify/sdk/settings";
import { checkArmAgents } from "./arm-agents";
import { attempt, inTransaction, isJsonObject, parseJsonObject } from "@factorify/runtime";
import type { SqliteDb } from "../platform/db/sqlite";
import { ControlPlaneError } from "../platform/schemas";
import { refuse } from "../platform/use-case";
import { oneLine, quoted } from "../platform/words";
import { definitionOf, foldersWithoutPlugin, importPluginFiles } from "./plugin-files";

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
const decodeFactory = Schema.decodeUnknownResult(VerticalFactoryCoreSchema);
/** Only what the vertical says: a setting it leaves out is no choice of its own, so nothing is filled in. */
const decodeReview = Schema.decodeUnknownResult(ReviewSettingsSchema.mapFields(Struct.map(Schema.toType)).mapFields(Struct.map(Schema.optionalKey)), { onExcessProperty: "error" });
const decodeReward = Schema.decodeUnknownResult(RewardFormulaSchema);
const decodeSchemas = Schema.decodeUnknownResult(WorkflowSchemasSchema);
const decodeUnit = Schema.decodeUnknownResult(UnitSchema, { onExcessProperty: "error" });
const decodeRubric = Schema.decodeUnknownResult(VerticalRubricSpecSchema);
const decodeArm = Schema.decodeUnknownResult(VerticalArmSpecSchema);

const jsonField = (item: Schema.Json, key: string): Schema.Json | undefined =>
  isJsonObject(item) ? item[key] : undefined;

const itemId = (item: Schema.Json, index: number): string => {
  const id = jsonField(item, "id");
  return typeof id === "string" ? id : `#${index}`;
};

/** Keep the items that decode; name each one that does not, and say why. */
const decodeItems = <A>(
  items: ReadonlyArray<Schema.Json>,
  decode: (item: Schema.Json) => Result.Result<A, { readonly message: string }>,
  describe: (item: Schema.Json, index: number, why: string) => string,
  warnings: Array<string>,
): ReadonlyArray<A> =>
  items.flatMap((item, index) =>
    Result.match(decode(item), {
      onFailure: ({ message }) => {
        warnings.push(describe(item, index, message.replace(/\s*\n\s*/g, " ")));
        return [];
      },
      onSuccess: (value) => [value],
    }),
  );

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
  return Result.map(measuredLearning(improve.success, reward), () => improve.success);
};

const decodeSupervisor = Schema.decodeUnknownResult(SupervisorSchema);

/** What a factory's `supervisor` holds, or why it cannot be used. */
const readSupervisor = (given: Schema.Json): Result.Result<SupervisorSettings, string> =>
  Result.mapError(decodeSupervisor(given), ({ message }) => `has an invalid supervisor (${oneLine(message)})`);

/** The arms that their workflows can read, as far as these say what an arm can set, and what to say of the rest. */
const readableArms = (source: string, factories: FactorifyVerticalPlugin["factories"], arms: FactorifyVerticalPlugin["arms"]) => {
  const warnings: Array<string> = [];
  const hints: Array<string> = [];
  const schemasOf = new Map(factories.map(({ id, schemas = {} }) => [id, schemas]));
  for (const [id, schemas] of schemasOf) {
    const reserved = reservedNames(schemas);
    if (reserved.length > 0) warnings.push(`${source}: the workflow of factory ${id} has the setting ${quoted(reserved)}, which means something else in an arm: give this setting another name`);
  }
  const readable = arms.filter(({ id, factoryId, configJson }) => {
    const [schemas, config] = [schemasOf.get(factoryId) ?? {}, parseJsonObject(configJson)];
    const factory = factories.find((one) => one.id === factoryId);
    const misfit = armMisfit(schemas, config);
    const why = misfit === undefined ? factory && Option.getOrUndefined(Result.getFailure(choicesSetBy(config, factory.agents ?? []))) : `its settings do not fit its workflow: ${misfit}`;
    if (why !== undefined) warnings.push(`${source}: arm ${id} was skipped: ${why}`);
    const stray = strayNames(schemas, config);
    if (why === undefined && stray.length > 0) {
      hints.push(`${source}: arm ${id} sets ${quoted(stray)}, which its workflow does not have. It has: ${settingNames(schemas).join(", ") || "none"}`);
    }
    return why === undefined;
  });
  return { arms: readable, warnings, hints };
};

interface CheckedVertical {
  readonly plugin: FactorifyVerticalPlugin | null;
  /** What had to be left out, and why. */
  readonly warnings: ReadonlyArray<string>;
  /** What works, but is likely a mistake. */
  readonly hints: ReadonlyArray<string>;
  /** The ids of the arms in the code, also of those that had to be left out. */
  readonly namedArms: ReadonlyArray<string>;
}

/**
 * Vertical modules are imported code, so their shape is checked here, item by item. A vertical
 * is plain data, so it is checked through JSON. A broken item is skipped with a warning naming
 * it, and a setting that makes no sense is left out, so one typo never hides a whole vertical or stores
 * what cannot be used.
 *
 * `taken` says who has each factory id, and by what each rubric judges. Verticals that are loaded together share it.
 */
export const checkVerticalPlugin = (source: string, candidate: object | undefined, taken = new Map<string, string>()): CheckedVertical => {
  const header = decodeHeader(definitionOf(candidate));
  if (Option.isNone(header)) {
    return {
      plugin: null,
      warnings: [`${source}: it needs \`export default definePlugin({ id, factories })\``],
      hints: [],
      namedArms: [],
    };
  }
  const { id, name, version, factories, rubrics, arms } = header.value;
  const warnings: Array<string> = [];
  const readFactories = decodeItems(
    factories,
    (item) =>
      Result.map(decodeFactory(item), (core): VerticalFactorySpec => {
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
        const supervisor = optIn("supervisor", readSupervisor, "nobody looks after it");
        const schemas = optIn("schemas", (given) => Result.mapError(decodeSchemas(given), ({ message }) => `has schemas that cannot be read (${oneLine(message)})`), "what its runs and arms are given is not checked");
        const review = optIn("review", (given) => Result.mapError(decodeReview(given), ({ message }) => `has an invalid review (${message})`), "its review page has the default settings");
        const unit = optIn("unit", (given) => Result.mapError(decodeUnit(given), ({ message }) => `has an invalid unit (${message})`), "its costs are not told for each piece of work");
        return { ...core, ...(schemas ? { schemas } : {}), ...(improve ? { improve } : {}), ...(supervisor ? { supervisor } : {}), ...(reward ? { reward } : {}), ...(review ? { review } : {}), ...(unit ? { unit } : {}) };
      }),
    (item, index, why) =>
      jsonField(item, "workflow") === undefined
        ? `${source}: factory ${itemId(item, index)} has no workflow, so nothing could carry out its runs, and was skipped`
        : `${source}: factory ${itemId(item, index)} is not a valid factory and was skipped: ${why}`,
    warnings,
  );
  const checkedRubrics = decodeItems(
    rubrics,
    decodeRubric,
    (item, index, why) => `${source}: rubric ${itemId(item, index)} is not a valid rubric and was skipped: ${why}`,
    warnings,
  );
  const skipped = new Set(rubrics.map(itemId));
  for (const { id } of checkedRubrics) skipped.delete(id);
  // Its work would pass by a mark that nobody chose.
  const checkedFactories = readFactories.filter(({ id, defaultRubricId }) => {
    if (skipped.has(defaultRubricId)) warnings.push(`${source}: factory ${id} was skipped as well, because it is judged by the rubric ${defaultRubricId}`);
    return !skipped.has(defaultRubricId);
  });
  const checkedArms = decodeItems(
    arms,
    decodeArm,
    (item, index, why) => `${source}: arm ${itemId(item, index)} is not a valid arm and was skipped: ${why}`,
    warnings,
  );
  const readable = readableArms(source, checkedFactories, checkedArms);
  const shared = checkedFactories.flatMap((factory) => {
    const first = taken.get(factory.id);
    taken.set(factory.id, `"${factory.name}" in ${source}`);
    return first === undefined ? [] : [`${source}: ${sharedId(factory.id, first, `"${factory.name}"`)}`];
  });
  const replaced = checkedRubrics.flatMap((rubric) => {
    const [key, judges] = [`rubric ${rubric.id}`, `${rubric.passThreshold} ${rubric.criteriaJson}`];
    const first = taken.get(key);
    taken.set(key, judges);
    if (first === undefined || first === judges) return [];
    return [`${source}: the rubric "${rubric.id}" has another pass mark or other criteria than an earlier one with this id. This one now counts for the factories of both. Give one an id of its own, or none`];
  });
  return {
    plugin: { id, name, version, factories: checkedFactories, rubrics: checkedRubrics, arms: readable.arms },
    warnings: [...warnings, ...readable.warnings],
    hints: [...shared, ...replaced, ...readable.hints],
    namedArms: arms.map(itemId),
  };
};

/** Write a plugin's rubrics, factories and arms. Joins the caller's transaction. */
export const writeVerticalPlugin = (db: SqliteDb, plugin: FactorifyVerticalPlugin): { readonly pluginId: string; readonly factoriesCount: number } => {
  const at = new Date().toISOString();
  for (const { id, name, version, passThreshold, criteriaJson } of plugin.rubrics) {
    upsertRubric(db.orm, { id, name, version, pass_threshold: passThreshold, criteria_json: criteriaJson, updated_at: at });
  }
  for (const f of plugin.factories) {
    upsertFactory(db.orm, {
      id: f.id,
      name: f.name,
      version: f.version,
      output_type: f.outputType,
      default_rubric_id: f.defaultRubricId,
      approval_mode: f.approvalMode,
      auto_approve_min_score: f.autoApproveMinScore ?? null,
      plugin_id: plugin.id,
      workflow_name: f.workflow.name,
      workflow_version: f.workflow.version,
      agents_json: JSON.stringify(f.agents ?? []),
      payload_schema_json: JSON.stringify(f.schemas ?? {}),
      reward_json: f.reward ? JSON.stringify(f.reward) : null,
      improve_json: f.improve ? JSON.stringify(f.improve) : null,
      supervisor_json: f.supervisor ? JSON.stringify(f.supervisor) : null,
      unit_name: f.unit?.name ?? null,
      updated_at: at,
    });
    applyVerticalReviewSettings(db.orm, { factoryId: f.id, settings: f.review, at });
  }
  for (const { id, factoryId, slug, status, configJson } of plugin.arms) {
    addArm(db.orm, { id, factory_id: factoryId, slug, status, config_json: configJson, updated_at: at });
  }
  return { pluginId: plugin.id, factoriesCount: plugin.factories.length };
};

export const registerVerticalPlugin = (db: SqliteDb, plugin: FactorifyVerticalPlugin): Effect.Effect<ReturnType<typeof writeVerticalPlugin>, ControlPlaneError> => {
  for (const { id, agents, improve, reward } of plugin.factories) {
    const checked = improve === undefined ? undefined : readImprove(improve, agents, reward);
    if (checked && Result.isFailure(checked)) return Effect.fail(refuse("bad_request", `Factory "${id}" ${checked.failure}`));
  }
  return inTransaction(db.orm, () => writeVerticalPlugin(db, plugin));
};

interface LoadedVerticalPlugin extends Pick<CheckedVertical, "warnings" | "hints"> {
  /** Null when nothing of it could be used. */
  readonly pluginId: string | null;
  readonly factoriesCount: number;
}
const NOT_LOADED = { pluginId: null, factoriesCount: 0 };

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
      if (!factory) return Effect.succeed(true);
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

/** What to say of the arms stored earlier that a new version of their workflow cannot read. */
const outdatedArms = (db: SqliteDb, source: string, { factories }: FactorifyVerticalPlugin): Effect.Effect<ReadonlyArray<string>, ControlPlaneError> =>
  Effect.gen(function* () {
    const found: Array<string> = [];
    for (const { id, schemas = {} } of factories) {
      for (const arm of yield* makeArms(db.orm).list(id)) {
        const why = arm.status === "retired" ? undefined : armMisfit(schemas, parseJsonObject(arm.config_json));
        if (why === undefined) continue;
        found.push(
          `${source}: the stored arm ${arm.id} no longer fits the workflow of ${id}, so its runs will fail: ${why}. An arm keeps its settings, because results were counted for them: retire this one, and give an arm with another name those that fit`,
        );
      }
    }
    return found;
  });

/** What to say of the arms that an earlier version of the code named, such as one that has another name now. The bandit still gives them runs. */
const armsLeftBehind = (db: SqliteDb, source: string, { factories }: FactorifyVerticalPlugin, namedArms: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<string>, ControlPlaneError> =>
  Effect.map(Effect.forEach(factories, ({ id }) => makeArms(db.orm).list(id)), (stored) =>
    stored
      .flat()
      // An arm that a person or a proposal made says so, and was never in the code.
      .filter(({ id, status, optimizer }) => status === "active" && optimizer === null && !namedArms.includes(id))
      .map(({ id, factory_id }) => `${source}: the arm ${id} of factory ${factory_id} is no longer in the code, but it is stored and active, so it still gets runs. To stop that: pnpm factorify cp bandits.setArmStatus --armId ${id} --status retired`),
  );

const isJsonArray = Schema.is(Schema.Array(Schema.Json));

/** Whether two JSON values are equal regardless of object key order. */
const sameJson = (a: Schema.Json | undefined, b: Schema.Json | undefined): boolean => {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (isJsonArray(a) || isJsonArray(b)) {
    return isJsonArray(a) && isJsonArray(b) && a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
  }
  if (!isJsonObject(a) || !isJsonObject(b)) return false;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => sameJson(a[key], b[key]));
};

/** Top-level keys whose stored value differs from what the vertical code now declares. */
const changedSettings = (stored: Schema.JsonObject, code: Schema.JsonObject): ReadonlyArray<string> =>
  [...new Set([...Object.keys(stored), ...Object.keys(code)])]
    .filter((key) => !sameJson(stored[key], code[key]))
    .sort();

/** What to say of stored arms whose code now sets other settings or retires them, because an arm keeps what its results were counted for. */
const driftedArms = (db: SqliteDb, source: string, { factories, arms }: FactorifyVerticalPlugin): Effect.Effect<ReadonlyArray<string>, ControlPlaneError> =>
  Effect.gen(function* () {
    const found: Array<string> = [];
    for (const { id, schemas = {} } of factories) {
      const stored = new Map((yield* makeArms(db.orm).list(id)).map((arm) => [arm.id, arm]));
      for (const arm of arms) {
        if (arm.factoryId !== id) continue;
        const row = stored.get(arm.id);
        if (row === undefined || row.status === "retired") continue;
        if (arm.status === "retired") {
          found.push(
            `${source}: the stored arm ${arm.id} of factory ${id} is still ${row.status}, although the code retires it${row.status === "active" ? ", so it still gets runs" : ""}. An arm keeps its status once stored: retire it with pnpm factorify cp bandits.setArmStatus --armId ${arm.id} --status retired`,
          );
          continue;
        }
        const current = parseJsonObject(row.config_json);
        // Already reported by outdatedArms with the stronger schema failure.
        if (armMisfit(schemas, current) !== undefined) continue;
        const changed = changedSettings(current, parseJsonObject(arm.configJson));
        if (changed.length === 0) continue;
        found.push(
          `${source}: the stored arm ${arm.id} of factory ${id} (${row.status}) keeps its old settings (${changed.join(", ")}), not what the code now has. An arm keeps its settings once stored, because results were counted for them: give the new settings an arm with a new id, and retire ${arm.id} with pnpm factorify cp bandits.setArmStatus --armId ${arm.id} --status retired`,
        );
      }
    }
    return found;
  });

/** What to say of the arms that were not stored, as after their factory got another id or was copied with them. */
const armsOfOthers = (db: SqliteDb, source: string, { arms }: FactorifyVerticalPlugin): Effect.Effect<ReadonlyArray<string>, ControlPlaneError> =>
  attempt("get", () =>
    arms.flatMap(({ id, factoryId }) => {
      const owner = findArmFactoryId(db.orm, id);
      return owner === factoryId ? [] : [`${source}: arm ${id} of factory ${factoryId} was skipped: an arm of factory ${owner} has this id, with the results of its runs. Give it an id of its own`];
    }),
  );

/** `providers` says which models and settings each provider offers, to check the arms with. */
export const loadVerticalPluginsFromDir = (
  db: SqliteDb,
  verticalsDir: string,
  providers: ReadonlyArray<PublicProviderView> = [],
): Effect.Effect<ReadonlyArray<LoadedVerticalPlugin>, ControlPlaneError> =>
  Effect.gen(function* () {
    const loaded: Array<LoadedVerticalPlugin> = [];
    const taken = new Map<string, string>();
    for (const { source, exported, problem } of yield* importPluginFiles(verticalsDir)) {
      if (problem !== undefined) {
        yield* Effect.logError(problem);
        loaded.push({ ...NOT_LOADED, warnings: [problem], hints: [] });
        continue;
      }
      const { namedArms, ...checked } = checkVerticalPlugin(source, exported, taken);
      const usable = checked.plugin ? yield* withoutUnusableArms(source, checked.plugin, providers) : undefined;
      const warnings = [...checked.warnings, ...(usable?.warnings ?? [])];
      const hints = [...checked.hints, ...(usable ? yield* armsLeftBehind(db, source, usable.plugin, namedArms) : [])];
      for (const warning of [...warnings, ...hints]) yield* Effect.logWarning(warning);
      if (!usable) {
        loaded.push({ ...NOT_LOADED, warnings, hints });
        continue;
      }
      const stored = yield* registerVerticalPlugin(db, usable.plugin);
      const unfit = [
        ...(yield* armsOfOthers(db, source, usable.plugin)),
        ...(yield* outdatedArms(db, source, usable.plugin)),
        ...(yield* driftedArms(db, source, usable.plugin)),
      ];
      for (const warning of unfit) yield* Effect.logWarning(warning);
      loaded.push({ ...stored, warnings: [...warnings, ...unfit], hints });
    }
    for (const { hint } of foldersWithoutPlugin(verticalsDir)) {
      yield* Effect.logWarning(hint);
      loaded.push({ ...NOT_LOADED, warnings: [], hints: [hint] });
    }
    if (loaded.every(({ pluginId }) => pluginId === null)) yield* Effect.logWarning(`No factory was found in ${verticalsDir}. FACTORIFY_VERTICALS_DIR says where they are, each in <name>/index.ts`);
    return loaded;
  });
