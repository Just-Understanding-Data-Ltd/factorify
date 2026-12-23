/**
 * A run is pinned to the factory definition it was created against: every creator (queue push,
 * schedule, webhook, child spawn, topic proposal) stores the factory's version and the name and
 * version of its typed workflow in the run's manifest_json through `pinRunManifest`. A worker that has
 * that version carries the run out, so changing a factory never changes a run already in flight.
 *
 * The factories domain depends on this one, so its table is read here as SQL text.
 */
import { asc, inArray, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { type ControlPlaneSqlite, decodeJson } from "@factorify/runtime";
import { workflowKey, type WorkflowRef, WorkflowRefSchema } from "@factorify/sdk/protocol";
import { OPEN_RUN_STATUSES } from "./run-status";
import { factoryRuns } from "./schema";

const FactoryDefinitionRows = Schema.Array(
  Schema.Struct({
    version: Schema.String,
    workflow_name: Schema.NullOr(Schema.String),
    workflow_version: Schema.NullOr(Schema.Int),
  }),
);
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)));
const decodeWorkflowManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ workflow: WorkflowRefSchema })));
const decodeInput = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ payload: Schema.optional(Schema.Json), payloadJson: Schema.optional(Schema.String) })),
);

/** A factory's version and workflow as they stand now, or undefined for an unknown factory. */
const liveFactory = (
  db: ControlPlaneSqlite,
  factoryId: string,
): { readonly version: string; readonly workflow: WorkflowRef | undefined } | undefined => {
  const [row] = Schema.decodeUnknownSync(FactoryDefinitionRows)(
    db.all(sql`SELECT version, workflow_name, workflow_version FROM factories WHERE id = ${factoryId} LIMIT 1`),
  );
  if (!row) return undefined;
  const { version, workflow_name: name, workflow_version } = row;
  return { version, workflow: name !== null && workflow_version !== null ? { name, version: workflow_version } : undefined };
};

/** The factory of GEPA proposals. The optimizer defines it, on which no domain can depend. */
const PROPOSAL_FACTORY_ID = "factorify-gepa";

/**
 * Why nobody may start a run of this factory, or undefined when they may: no worker could ever carry it
 * out, or it would be a proposal outside the limits on those (INV-GEPA-004). Every creator of runs asks
 * first, except the one that makes proposals.
 */
export const factoryRefusal = (db: ControlPlaneSqlite, factoryId: string): string | undefined => {
  const factory = liveFactory(db, factoryId);
  if (!factory) return `There is no factory "${factoryId}"`;
  if (factoryId === PROPOSAL_FACTORY_ID) return `Runs of "${factoryId}" are started by asking for a proposal`;
  return factory.workflow ? undefined : `Factory "${factoryId}" has no workflow, so its runs cannot be carried out. Give it one and load it again`;
};

/**
 * A new run's manifest_json with its factory's version and workflow added. They overwrite any the
 * creator supplied.
 */
export const pinRunManifest = (db: ControlPlaneSqlite, factoryId: string, manifestJson: string): string => {
  const factory = liveFactory(db, factoryId);
  return JSON.stringify({ ...decodeManifest(manifestJson), factoryVersion: factory?.version, workflow: factory?.workflow });
};

/** The typed workflow a run carries out, or undefined for one made of the stages that came before workflows. */
export const pinnedWorkflow = (manifestJson: string): WorkflowRef | undefined =>
  Option.getOrUndefined(decodeWorkflowManifest(manifestJson))?.workflow;

/** Every run that is not over and has a workflow, oldest first. */
export const openRunWorkflows = (db: ControlPlaneSqlite): ReadonlyArray<{ readonly id: string; readonly status: string; readonly workflow: string }> =>
  db
    .select({ id: factoryRuns.id, status: factoryRuns.status, manifest_json: factoryRuns.manifest_json })
    .from(factoryRuns)
    .where(inArray(factoryRuns.status, [...OPEN_RUN_STATUSES]))
    .orderBy(asc(factoryRuns.created_at))
    .all()
    .flatMap(({ id, status, manifest_json }) => {
      const pinned = pinnedWorkflow(manifest_json);
      return pinned ? [{ id, status, workflow: workflowKey(pinned) }] : [];
    });

const decodeMadeWith = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ config: Schema.optional(Schema.JsonObject), factoryVersion: Schema.optional(Schema.String) })),
);

/** What a run was made with: its arm's settings, and the version of its factory. */
export const madeWith = (manifestJson: string): { readonly settings: Schema.JsonObject; readonly version: string | null } => {
  const manifest = Option.getOrUndefined(decodeMadeWith(manifestJson));
  return { settings: manifest?.config ?? {}, version: manifest?.factoryVersion ?? null };
};

/** What a run was asked for. A child run also keeps the text it was given, because its payload holds objects only. */
export const runInput = (manifestJson: string): Schema.Json => {
  const manifest = Option.getOrUndefined(decodeInput(manifestJson));
  return Option.getOrElse(decodeJson(manifest?.payloadJson), () => manifest?.payload ?? {});
};
