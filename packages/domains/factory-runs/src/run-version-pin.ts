/**
 * A run is pinned to the factory definition it was created against: every creator (queue push,
 * schedule, webhook, child spawn, topic proposal) stores the factory version, a hash of its
 * stages_json and its ordered stage ids in the run's manifest_json through `pinRunManifest`.
 * Resume, rewind and downstream invalidation read the pinned list, so editing a factory never
 * changes the path of a run already in flight.
 *
 * The control-plane factories table has no Drizzle definition yet (its name collides with the edge
 * scaffold), and factory-runs cannot depend on the factories domain, so the row is read with
 * parameterised Drizzle `sql` and decoded with a schema.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";

export interface FactoryPin {
  readonly factoryVersion: string;
  readonly stagesSha256: string;
  readonly stageIds: ReadonlyArray<string>;
}

const FactoryDefinitionRows = Schema.Array(Schema.Struct({ version: Schema.String, stages_json: Schema.String }));
const decodeStageList = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Json)));
const decodeStageId = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));
const decodeRunnable = Schema.decodeUnknownOption(Schema.Struct({ run: Schema.JsonObject }));
const decodePlannedManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ stagePlan: Schema.Array(Schema.JsonObject) })),
);
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)));
const decodePinnedStageIds = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ stageIds: Schema.Array(Schema.String) })),
);

/** The ids of a stages_json list in order; entries without a string id are skipped. */
const stageIdsOf = (stagesJson: string): ReadonlyArray<string> =>
  Option.getOrElse(decodeStageList(stagesJson), () => []).flatMap((stage) =>
    Option.match(decodeStageId(stage), { onNone: () => [], onSome: ({ id }) => [id] }),
  );

const liveStagesJson = (db: ControlPlaneSqlite, factoryId: string) =>
  Schema.decodeUnknownSync(FactoryDefinitionRows)(
    db.all(sql`SELECT version, stages_json FROM factories WHERE id = ${factoryId} LIMIT 1`),
  )[0];

/** The factory's definition as it stands now, or undefined for an unknown factory. */
export const pinFactoryDefinition = (db: ControlPlaneSqlite, factoryId: string): FactoryPin | undefined => {
  const factory = liveStagesJson(db, factoryId);
  return factory
    ? {
        factoryVersion: factory.version,
        stagesSha256: createHash("sha256").update(factory.stages_json).digest("hex"),
        stageIds: stageIdsOf(factory.stages_json),
      }
    : undefined;
};

/**
 * A new run's manifest_json with its factory pin added: the pin keys overwrite any the creator
 * supplied. A run of an unknown factory has nothing to pin and keeps its manifest as it is.
 */
export const pinRunManifest = (db: ControlPlaneSqlite, factoryId: string, manifestJson: string): string => {
  const { stagePlan: supplied, ...manifest } = decodeManifest(manifestJson);
  const pin = pinFactoryDefinition(db, factoryId);
  if (!pin) return supplied === undefined ? manifestJson : JSON.stringify(manifest);
  // Stages that say how they run are kept whole: the run carries out its own copy.
  const stages = Option.getOrElse(decodeStageList(liveStagesJson(db, factoryId)?.stages_json ?? "[]"), () => []);
  const planned = stages.some((stage) => Option.isSome(decodeRunnable(stage)));
  return JSON.stringify({ ...manifest, ...pin, ...(planned ? { stagePlan: stages } : {}) });
};

/** Whether a run's stages say how they run, so it advances stage by stage. */
export const isPlannedRun = (manifestJson: string): boolean => Option.isSome(decodePlannedManifest(manifestJson));

const decodeReviewStage = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String, rewindTo: Schema.String }));

/** Where a planned run's review stage sends a rewind that names no stage, when it says. */
export const reviewRewindTarget = (manifestJson: string, stageId: string): string | undefined =>
  Option.getOrElse(decodePlannedManifest(manifestJson), () => ({ stagePlan: [] })).stagePlan
    .flatMap((stage) => Option.toArray(decodeReviewStage(stage)))
    .find((stage) => stage.id === stageId)?.rewindTo;

/** The stage ids a manifest pinned, or undefined for a run created before pinning. */
export const pinnedStageIds = (manifestJson: string): ReadonlyArray<string> | undefined =>
  Option.getOrUndefined(Option.map(decodePinnedStageIds(manifestJson), ({ stageIds }) => stageIds));

/**
 * The stage list that governs a run: its pinned list, else (a run created before pinning) its
 * factory's current list, else undefined when neither exists.
 */
export const runStageIds = (
  db: ControlPlaneSqlite,
  run: { readonly factory_id: string; readonly manifest_json: string },
): ReadonlyArray<string> | undefined => {
  const pinned = pinnedStageIds(run.manifest_json);
  if (pinned) return pinned;
  const factory = liveStagesJson(db, run.factory_id);
  return factory ? stageIdsOf(factory.stages_json) : undefined;
};
