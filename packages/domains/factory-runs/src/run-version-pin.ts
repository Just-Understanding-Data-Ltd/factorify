/**
 * A run is pinned to the factory definition it was created against: every creator (queue push,
 * schedule, webhook, child spawn, topic proposal) stores the factory's version, the name and version
 * of its typed workflow, and its rubric with its version, pass mark and criteria in the run's manifest_json through
 * `pinRunManifest`. A worker that has that version carries the run out, so changing a factory or its
 * rubric never changes a run already in flight. Only the factory's rule for reviews is read as it stands.
 *
 * The domain of factories depends on this one, so its table is read here as SQL text, joined with that of its rubric.
 */
import { asc, eq, inArray, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer/proposal";
import { type ControlPlaneSqlite, decodeJson } from "@factorify/runtime";
import { workflowKey, type WorkflowRef, WorkflowRefSchema } from "@factorify/sdk/protocol";
import { OPEN_RUN_STATUSES } from "./run-status";
import { factoryRuns } from "./schema";

const FactoryDefinitionRows = Schema.Array(
  Schema.Struct({
    version: Schema.String,
    workflow_name: Schema.NullOr(Schema.String),
    workflow_version: Schema.NullOr(Schema.Int),
    approval_mode: Schema.String,
    unit_name: Schema.NullOr(Schema.String),
    rubric_id: Schema.NullOr(Schema.String),
    rubric_version: Schema.NullOr(Schema.String),
    pass_threshold: Schema.NullOr(Schema.Number),
    criteria_json: Schema.NullOr(Schema.String),
  }),
);
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)));
const decodeWorkflowManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ workflow: WorkflowRefSchema })));
const RubricName = Schema.optional(Schema.NullOr(Schema.String));
const decodeRubric = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ rubric: Schema.Struct({ id: RubricName, version: RubricName, passMark: Schema.Number }) })),
);
const decodeInput = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ payload: Schema.optional(Schema.Json), payloadJson: Schema.optional(Schema.String) })),
);

/** The rubric pass mark when a run's factory names no rubric: the rubrics table's default. */
export const DEFAULT_RUBRIC_PASS_THRESHOLD = 85;

/** A factory's version, workflow and rubric, who approves its work and what one good run makes, as they stand now, or undefined for an unknown factory. */
const liveFactory = (db: ControlPlaneSqlite, factoryId: string) => {
  const [row] = Schema.decodeUnknownSync(FactoryDefinitionRows)(
    db.all(sql`SELECT f.version, f.workflow_name, f.workflow_version, COALESCE(f.chosen_approval_mode, f.approval_mode) AS approval_mode, f.unit_name,
        rb.id AS rubric_id, rb.version AS rubric_version, rb.pass_threshold, rb.criteria_json
      FROM factories f LEFT JOIN rubrics rb ON rb.id = f.default_rubric_id WHERE f.id = ${factoryId}`),
  );
  if (!row) return undefined;
  const { version, workflow_name: name, workflow_version, approval_mode, unit_name, rubric_id, rubric_version, pass_threshold, criteria_json } = row;
  return {
    version,
    workflow: name !== null && workflow_version !== null ? { name, version: workflow_version } : undefined,
    rubric: { id: rubric_id, version: rubric_version, passMark: pass_threshold ?? DEFAULT_RUBRIC_PASS_THRESHOLD, criteriaJson: criteria_json },
    approvalMode: approval_mode,
    unit: unit_name,
  };
};

/** A factory's pass mark as it stands, which its next runs get. A run has its own: RUN_PASS_THRESHOLD_SQL. */
export const factoryPassMark = (db: ControlPlaneSqlite, factoryId: string): number =>
  liveFactory(db, factoryId)?.rubric.passMark ?? DEFAULT_RUBRIC_PASS_THRESHOLD;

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
 * A new run's manifest_json with its factory's version, workflow and rubric added. They overwrite any
 * the creator supplied.
 */
export const pinRunManifest = (db: ControlPlaneSqlite, factoryId: string, manifestJson: string): string => {
  const factory = liveFactory(db, factoryId);
  return JSON.stringify({ ...decodeManifest(manifestJson), factoryVersion: factory?.version, workflow: factory?.workflow, rubric: factory?.rubric });
};

/**
 * What a run is held to: the rubric that it was created with, and what its factory says as it stands of who approves
 * its work and what one good run makes. A run from before runs kept a rubric is held to the pass mark of its
 * factory's, and nothing says which rubric it was made with.
 */
export const heldTo = (db: ControlPlaneSqlite, runId: string) => {
  const run = db.select({ factory_id: factoryRuns.factory_id, manifest_json: factoryRuns.manifest_json }).from(factoryRuns).where(eq(factoryRuns.id, runId)).get();
  const factory = run && liveFactory(db, run.factory_id);
  const pinned = Option.getOrUndefined(decodeRubric(run?.manifest_json))?.rubric;
  return {
    rubric: { id: pinned?.id ?? null, version: pinned?.version ?? null, passMark: pinned?.passMark ?? factory?.rubric.passMark ?? DEFAULT_RUBRIC_PASS_THRESHOLD },
    approvalMode: factory?.approvalMode ?? null,
    unit: factory?.unit ?? null,
  };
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
