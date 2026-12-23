/**
 * The records of GEPA proposals: which runs propose something for which factory, what became of them, and
 * the candidate arm made from an accepted answer. A proposal is a run of the proposal factory whose payload
 * names its target. Every function joins the caller's transaction. Neither factory_runs nor bandit_arms has a
 * Drizzle definition yet, so these are parameterised Drizzle `sql`, and rows are decoded with a schema.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { Schema } from "effect";
import { OPEN_RUN_STATUSES } from "@factorify/factory-runs";
import { type ControlPlaneSqlite, countOf, isJsonObject } from "@factorify/runtime";

const target = sql`json_extract(r.manifest_json, '$.payload.targetFactoryId')`;

/** The arm of a proposal run has an id made from the run's, so a second one cannot be inserted. */
const proposedArmId = (runId: string): string => `arm_${runId}`;

/** The run in scope has its arm, or it was recorded that it gets none. */
const settled = sql`(EXISTS (SELECT 1 FROM bandit_arms a WHERE a.id = 'arm_' || r.id)
  OR EXISTS (SELECT 1 FROM factory_events e WHERE e.run_id = r.id AND e.event_type = 'gepa_candidate_refused'))`;

const ENDED = sql`('run_passed', 'run_failed', 'run_rejected')`;
/** When the run in scope last ended. Its row does not say: a later annotation or score changes `updated_at`. */
export const endedAt = sql`(SELECT MAX(e.occurred_at) FROM factory_events e WHERE e.run_id = r.id AND e.event_type IN ${ENDED})`;

const ProposalRows = Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String, instance_id: Schema.String, settled: Schema.Number }));

export interface ProposalRun {
  readonly runId: string;
  readonly status: string;
  /** The provider instance that proposes. */
  readonly instanceId: string;
  /** Not finished yet, or its answer has not been looked at. */
  readonly underWay: boolean;
}

/** The last proposal for this factory. There is one at a time, so no other can be under way. */
export const latestProposal = (db: ControlPlaneSqlite, proposalFactoryId: string, factoryId: string): ProposalRun | undefined => {
  const [run] = Schema.decodeUnknownSync(ProposalRows)(
    db.all(sql`SELECT r.id, r.status, COALESCE(json_extract(r.manifest_json, '$.payload.proposer.instanceId'), '') AS instance_id, ${settled} AS settled
      FROM factory_runs r WHERE r.factory_id = ${proposalFactoryId} AND ${target} = ${factoryId} ORDER BY r.rowid DESC LIMIT 1`),
  );
  if (!run) return undefined;
  const { id: runId, status, instance_id: instanceId } = run;
  return { runId, status, instanceId, underWay: OPEN_RUN_STATUSES.some((open) => open === status) || (status === "passed" && run.settled === 0) };
};

const AtRows = Schema.Array(Schema.Struct({ at: Schema.NullOr(Schema.String) }));

/** When this arm's instructions for this agent were last worked on, whatever became of it. */
export const lastProposedAt = (db: ControlPlaneSqlite, proposalFactoryId: string, of: { readonly factoryId: string; readonly armId: string; readonly agent: string }): string | undefined =>
  Schema.decodeUnknownSync(AtRows)(
    db.all(sql`SELECT MAX(r.created_at) AS at FROM factory_runs r WHERE r.factory_id = ${proposalFactoryId} AND ${target} = ${of.factoryId}
      AND json_extract(r.manifest_json, '$.payload.parentArmId') = ${of.armId} AND json_extract(r.manifest_json, '$.payload.agent') = ${of.agent}`),
  )[0]?.at ?? undefined;

/** How many proposals were created from `since` on, for whichever factory and however they ended. */
export const countProposalsSince = (db: ControlPlaneSqlite, proposalFactoryId: string, since: string): number =>
  countOf(db, sql`SELECT COUNT(*) AS n FROM factory_runs WHERE factory_id = ${proposalFactoryId} AND created_at >= ${since}`);

/** How many proposals there have been for this factory. */
export const countProposalsFor = (db: ControlPlaneSqlite, proposalFactoryId: string, factoryId: string): number =>
  countOf(db, sql`SELECT COUNT(*) AS n FROM factory_runs r WHERE r.factory_id = ${proposalFactoryId} AND ${target} = ${factoryId}`);

/** Proposed arms of this factory that nobody has made active or retired. */
export const countUndecidedProposals = (db: ControlPlaneSqlite, factoryId: string): number =>
  countOf(db, sql`SELECT COUNT(*) AS n FROM bandit_arms WHERE factory_id = ${factoryId} AND status = 'candidate' AND optimizer = 'gepa'`);

/**
 * How many runs of this factory have finished since a proposal was last made for it, or was last looked for
 * and found to have nothing to learn from.
 */
export const countRunsSinceProposal = (db: ControlPlaneSqlite, proposalFactoryId: string, factoryId: string): number =>
  countOf(
    db,
    sql`SELECT COUNT(DISTINCT run_id) AS n FROM factory_events WHERE factory_id = ${factoryId} AND event_type IN ${ENDED}
      AND occurred_at > MAX(
        COALESCE((SELECT MAX(r.created_at) FROM factory_runs r WHERE r.factory_id = ${proposalFactoryId} AND ${target} = ${factoryId}), ''),
        COALESCE((SELECT MAX(occurred_at) FROM factory_events WHERE factory_id = ${factoryId} AND event_type = 'gepa_proposal_skipped'), ''))`,
  );

/**
 * How many runs of this factory received a reward metric since a proposal was last made for it,
 * or was last looked for and skipped. Uses the `metric_recorded` event's recording time.
 */
export const countRewardRunsSinceProposal = (
  db: ControlPlaneSqlite,
  proposalFactoryId: string,
  factoryId: string,
  metricKeys: ReadonlyArray<string>,
): number => {
  if (metricKeys.length === 0) return 0;
  const keys = sql.join(
    metricKeys.map((key) => sql`${key}`),
    sql`, `,
  );
  return countOf(
    db,
    sql`SELECT COUNT(DISTINCT run_id) AS n FROM factory_events
      WHERE factory_id = ${factoryId}
        AND event_type = 'metric_recorded'
        AND json_extract(payload_json, '$.metricKey') IN (${keys})
        AND occurred_at > MAX(
          COALESCE((SELECT MAX(r.created_at) FROM factory_runs r WHERE r.factory_id = ${proposalFactoryId} AND ${target} = ${factoryId}), ''),
          COALESCE((SELECT MAX(occurred_at) FROM factory_events WHERE factory_id = ${factoryId} AND event_type = 'gepa_proposal_skipped'), ''))`,
  );
};

const AnsweredRows = Schema.Array(Schema.Struct({ id: Schema.String, payload: Schema.String }));

/** Proposal runs that passed and whose answer has not been looked at, with the input each was given. */
export const unsettledProposals = (db: ControlPlaneSqlite, proposalFactoryId: string): ReadonlyArray<{ readonly runId: string; readonly payloadJson: string }> =>
  Schema.decodeUnknownSync(AnsweredRows)(
    db.all(sql`SELECT r.id, COALESCE(json_extract(r.manifest_json, '$.payload'), '{}') AS payload FROM factory_runs r
      WHERE r.factory_id = ${proposalFactoryId} AND r.status = 'passed' AND NOT ${settled} ORDER BY r.created_at, r.id`),
  ).map(({ id, payload }) => ({ runId: id, payloadJson: payload }));

/** What an arm's config says about itself rather than about how its runs are done. */
const ARM_MARKS: ReadonlyArray<string> = ["role", "configHash", "createdBy"];

/** An arm's settings with its role, who made it, and a hash of the settings that ignores the order of keys. */
export const stampArmConfig = (
  config: Schema.JsonObject,
  marks: { readonly role: string; readonly createdBy: string },
): { readonly configJson: string; readonly configHash: string } => {
  const canonical = Object.fromEntries(Object.entries(config).sort(([a], [b]) => a.localeCompare(b)));
  const configHash = createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
  return { configJson: JSON.stringify({ ...canonical, role: marks.role, configHash, createdBy: marks.createdBy }), configHash };
};

/** The parent's settings with other instructions for one agent, and nothing else changed. */
export const withInstructions = (parent: Schema.JsonObject, agent: string, instructions: string): Schema.JsonObject => {
  const settings = Object.fromEntries(Object.entries(parent).filter(([key]) => !ARM_MARKS.includes(key)));
  const agents = isJsonObject(settings["agents"]) ? settings["agents"] : {};
  const before = isJsonObject(agents[agent]) ? agents[agent] : {};
  return { ...settings, agents: { ...agents, [agent]: { ...before, instructions } } };
};

/** What a proposed arm says about where it came from, for whoever decides on it. */
export const ArmProposalSchema = Schema.Struct({
  runId: Schema.String,
  agent: Schema.String,
  diagnosis: Schema.String,
  /** The instructions the parent arm gives. The new ones are in the arm's own settings. */
  before: Schema.String,
});
export type ArmProposal = typeof ArmProposalSchema.Type;

export interface ProposedArm {
  readonly factoryId: string;
  readonly parent: { readonly id: string; readonly slug: string };
  /** The settings without marks. */
  readonly config: Schema.JsonObject;
  readonly proposal: ArmProposal;
  readonly at: string;
}

/** Add the candidate arm of a proposal run. Undefined when the run has its arm already. */
export const insertProposedArm = (db: ControlPlaneSqlite, { factoryId, parent, config, proposal, at }: ProposedArm): { readonly armId: string; readonly slug: string } | undefined => {
  const armId = proposedArmId(proposal.runId);
  // The name says whose child it is, not the whole family.
  const slug = `${parent.slug.replace(/-gepa-[a-z0-9]+$/, "")}-gepa-${proposal.runId.slice(-6)}`;
  const { configJson } = stampArmConfig(config, { role: "gepa", createdBy: "gepa" });
  const added = db.run(sql`INSERT INTO bandit_arms (id, factory_id, slug, status, parent_arm_id, optimizer, config_json, proposal_json, updated_at)
    VALUES (${armId}, ${factoryId}, ${slug}, 'candidate', ${parent.id}, 'gepa', ${configJson}, ${JSON.stringify(proposal)}, ${at})
    ON CONFLICT(id) DO NOTHING`);
  return Number(added.changes) > 0 ? { armId, slug } : undefined;
};
