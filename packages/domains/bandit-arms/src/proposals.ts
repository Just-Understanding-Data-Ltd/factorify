/**
 * The records of GEPA proposals: which runs propose something for which factory, what became of them, and
 * the candidate arm made from an accepted answer. A proposal is a run of the proposal factory whose payload
 * names its target. Every function joins the caller's transaction.
 */
import { createHash } from "node:crypto";
import { and, count, eq, gte, sql } from "drizzle-orm";
import { Schema } from "effect";
import { OPEN_RUN_STATUSES } from "@domains/factory-runs";
import { factoryRuns } from "@domains/factory-runs/schema";
import { type ControlPlaneSqlite, countOf, isJsonObject } from "@factorify/runtime";
import { ARM_MARKS, type ArmProposal, type ProposalRun } from "./arm-schema";
import { banditArms } from "./schema";

const target = sql`json_extract(r.manifest_json, '$.payload.targetFactoryId')`;

/** The arm of a proposal run has an id made from the run's, so a second one cannot be inserted. */
const proposedArmId = (runId: string): string => `arm_${runId}`;

/** The run in scope has its arm, or it was recorded that it gets none. */
const settled = sql`(EXISTS (SELECT 1 FROM bandit_arms a WHERE a.id = 'arm_' || r.id)
  OR EXISTS (SELECT 1 FROM factory_events e WHERE e.run_id = r.id AND e.event_type = 'gepa_candidate_refused'))`;

/** Whether this proposal run has its arm, or was recorded to get none. */
export const isSettled = (db: ControlPlaneSqlite, runId: string): boolean =>
  countOf(db, sql`SELECT COUNT(*) AS n FROM factory_runs r WHERE r.id = ${runId} AND ${settled}`) > 0;

const ENDED = sql`('run_passed', 'run_failed', 'run_rejected')`;
/** When the run in scope last ended. Its row does not say: a later annotation or score changes `updated_at`. */
export const endedAt = sql`(SELECT MAX(e.occurred_at) FROM factory_events e WHERE e.run_id = r.id AND e.event_type IN ${ENDED})`;

const ProposalRows = Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String, instance_id: Schema.String, settled: Schema.Number }));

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
  db
    .select({ n: count() })
    .from(factoryRuns)
    .where(and(eq(factoryRuns.factory_id, proposalFactoryId), gte(factoryRuns.created_at, since)))
    .get()?.n ?? 0;

/** How many proposals there have been for this factory. */
export const countProposalsFor = (db: ControlPlaneSqlite, proposalFactoryId: string, factoryId: string): number =>
  countOf(db, sql`SELECT COUNT(*) AS n FROM factory_runs r WHERE r.factory_id = ${proposalFactoryId} AND ${target} = ${factoryId}`);

/** Proposed arms of this factory that nobody has made active or retired. */
export const countUndecidedProposals = (db: ControlPlaneSqlite, factoryId: string): number =>
  db
    .select({ n: count() })
    .from(banditArms)
    .where(and(eq(banditArms.factory_id, factoryId), eq(banditArms.status, "candidate"), eq(banditArms.optimizer, "gepa")))
    .get()?.n ?? 0;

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
  const settings = Object.fromEntries(Object.entries(parent).filter(([key]) => !ARM_MARKS.has(key)));
  const agents = isJsonObject(settings["agents"]) ? settings["agents"] : {};
  const before = isJsonObject(agents[agent]) ? agents[agent] : {};
  return { ...settings, agents: { ...agents, [agent]: { ...before, instructions } } };
};

interface ProposedArm {
  readonly factoryId: string;
  readonly parent: { readonly id: string; readonly slug: string };
  /** The settings without marks. */
  readonly config: Schema.JsonObject;
  readonly proposal: ArmProposal;
  readonly at: string;
}

/** Add the candidate arm of a proposal run that is not settled yet. */
export const insertProposedArm = (db: ControlPlaneSqlite, { factoryId, parent, config, proposal, at }: ProposedArm): { readonly armId: string; readonly slug: string } => {
  const armId = proposedArmId(proposal.runId);
  // The name says whose child it is, not the whole family.
  const slug = `${parent.slug.replace(/-gepa-[a-z0-9]+$/, "")}-gepa-${proposal.runId.slice(-6)}`;
  const { configJson } = stampArmConfig(config, { role: "gepa", createdBy: "gepa" });
  db.insert(banditArms)
    .values({
      id: armId,
      factory_id: factoryId,
      slug,
      status: "candidate",
      parent_arm_id: parent.id,
      optimizer: "gepa",
      config_json: configJson,
      proposal_json: JSON.stringify(proposal),
      updated_at: at,
    })
    .run();
  return { armId, slug };
};
