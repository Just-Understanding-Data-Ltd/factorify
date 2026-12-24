/**
 * The records of GEPA proposals: which runs propose something for which factory, what became of them, and
 * the candidate arm made from an accepted answer. A proposal is a run of the proposal factory whose payload
 * names its target, so there is no table of them. Every function joins the caller's transaction.
 */
import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNull, max, notExists, type SQL, sql } from "drizzle-orm";
import { Option, Schema } from "effect";
import { CLOSING_EVENTS, eventTypeInRun, isRunStatus, OPEN_RUN_STATUSES, recordedFor, type RunStatus } from "@domains/factory-runs";
import { factoryEvents, factoryRuns } from "@domains/factory-runs/schema";
import { PROPOSAL_FACTORY_ID, ProposalInput } from "@factorify/optimizer/proposal";
import { type ControlPlaneSqlite, isJsonObject } from "@factorify/runtime";
import { type ArmStatus, ArmStatusSchema, type RewardFormula } from "@factorify/sdk/factory-settings";
import { ARM_MARKS, type ArmProposal, type ProposalRun, type ProposalStatus, type TwoLevelArmState } from "./arm-schema";
import type { BanditArmRow } from "./arms";
import { banditArms } from "./schema";

/** What a proposal is by the status of its run. Once that passed, the arm made of its answer tells. */
const BY_RUN: Readonly<Record<Exclude<RunStatus, "passed">, ProposalStatus>> = {
  queued: "queued",
  sleeping: "queued",
  paused: "queued",
  "waiting-human-review": "queued",
  running: "running",
  cancelled: "cancelled",
  terminated: "cancelled",
  failed: "failed",
  rejected: "failed",
  timed_out: "failed",
};
const BY_ARM: Readonly<Record<ArmStatus, ProposalStatus>> = { candidate: "awaiting_decision", active: "activated", retired: "retired" };
const isArmStatus = Schema.is(ArmStatusSchema);

/** The one status of a proposal, from the status of its run, that of its arm, and whether it was recorded to get none. */
export const deriveProposalStatus = (of: { readonly runStatus: string; readonly armStatus: string | null; readonly refused: boolean }): ProposalStatus => {
  if (!isRunStatus(of.runStatus)) return "failed";
  if (of.runStatus !== "passed") return BY_RUN[of.runStatus];
  if (isArmStatus(of.armStatus)) return BY_ARM[of.armStatus];
  return of.refused ? "refused" : "collecting";
};

/** The arm of a proposal run has an id made from the run's, so a second one cannot be inserted. */
const proposedArmId = (runId: string): string => `arm_${runId}`;

const isProposal = eq(factoryRuns.factory_id, PROPOSAL_FACTORY_ID);
const asked = (field: "targetFactoryId" | "parentArmId" | "agent", value: string): SQL =>
  sql`json_extract(${factoryRuns.manifest_json}, ${`$.payload.${field}`}) = ${value}`;
const REFUSED = "gepa_candidate_refused";

/** What the run of a proposal was created with. With an idempotency key goes a hash of the request it stands for. */
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      payload: ProposalInput,
      proposalIdempotency: Schema.optionalKey(Schema.Struct({ key: Schema.String, requestSha256: Schema.String })),
    }),
  ),
);
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ reason: Schema.String })));

/** Proposals as their runs, their arms and their events tell them. */
const readProposals = (db: ControlPlaneSqlite, { where, orderBy, limit }: { readonly where?: SQL | undefined; readonly orderBy: ReadonlyArray<SQL>; readonly limit?: number }) => {
  const runs = db
    .select({
      id: factoryRuns.id,
      runStatus: factoryRuns.status,
      manifestJson: factoryRuns.manifest_json,
      cost_millicents: factoryRuns.cost_millicents,
      last_error: factoryRuns.last_error,
      history_pruned_at: factoryRuns.history_pruned_at,
      created_at: factoryRuns.created_at,
      updated_at: factoryRuns.updated_at,
      arm: banditArms,
    })
    .from(factoryRuns)
    .leftJoin(banditArms, eq(banditArms.id, sql`'arm_' || ${factoryRuns.id}`))
    .where(and(isProposal, where))
    .orderBy(...orderBy)
    // SQLite takes a negative number for no limit.
    .limit(limit ?? -1)
    .all();
  const events = db
    .select({ runId: factoryEvents.run_id, type: factoryEvents.event_type, actor: factoryEvents.actor, payloadJson: factoryEvents.payload_json })
    .from(factoryEvents)
    .where(and(inArray(factoryEvents.run_id, runs.map(({ id }) => id)), inArray(eventTypeInRun, ["run_created", REFUSED])))
    .orderBy(asc(sql`rowid`))
    .all();
  return runs.map(({ runStatus, manifestJson, ...run }) => {
    const event = (type: string) => events.find((each) => each.runId === run.id && each.type === type);
    const manifest = Option.getOrUndefined(decodeManifest(manifestJson));
    const refused = event(REFUSED);
    return {
      ...run,
      status: deriveProposalStatus({ runStatus, armStatus: run.arm?.status ?? null, refused: refused !== undefined }),
      /** Null when it cannot be read. */
      input: manifest?.payload ?? null,
      /** The request that its idempotency key stands for, if it was asked for with one. */
      requestSha256: manifest?.proposalIdempotency?.requestSha256 ?? null,
      askedBy: event("run_created")?.actor ?? null,
      /** Why no arm was made of its answer. */
      refusal: Option.getOrNull(decodeRefusal(refused?.payloadJson))?.reason ?? null,
    };
  });
};

export type ProposalRecord = ReturnType<typeof readProposals>[number];

export const findProposal = (db: ControlPlaneSqlite, runId: string): ProposalRecord | undefined =>
  readProposals(db, { where: eq(factoryRuns.id, runId), orderBy: [], limit: 1 })[0];

/** The proposal that was first asked for with this idempotency key. */
export const findProposalByKey = (db: ControlPlaneSqlite, key: string): ProposalRecord | undefined =>
  readProposals(db, { where: sql`json_extract(${factoryRuns.manifest_json}, '$.proposalIdempotency.key') = ${key}`, orderBy: [asc(sql`${factoryRuns}.rowid`)], limit: 1 })[0];

interface ProposalFilter {
  readonly factoryId?: string | undefined;
  readonly status?: ProposalStatus | undefined;
  readonly after?: { readonly createdAt: string; readonly id: string } | undefined;
  readonly limit: number;
}

/**
 * Proposals, the newest first, from the one after `after`: one more than `limit`, which says whether there is
 * another page. No column holds the status, so with one to look for they are read a page at a time until enough are found.
 */
export const listProposals = (db: ControlPlaneSqlite, { factoryId, status, after, limit }: ProposalFilter): ReadonlyArray<ProposalRecord> => {
  const most = limit + 1;
  const found: Array<ProposalRecord> = [];
  let from = after;
  for (;;) {
    const page = readProposals(db, {
      where: and(
        factoryId === undefined ? undefined : asked("targetFactoryId", factoryId),
        from && sql`(${factoryRuns.created_at}, ${factoryRuns.id}) < (${from.createdAt}, ${from.id})`,
      ),
      orderBy: [desc(factoryRuns.created_at), desc(factoryRuns.id)],
      limit: most,
    });
    found.push(...page.filter((proposal) => status === undefined || proposal.status === status));
    const last = page.at(-1);
    if (last === undefined || page.length < most || found.length >= most) return found.slice(0, most);
    from = { createdAt: last.created_at, id: last.id };
  }
};

/** Not finished yet, or its answer has not been looked at. */
const UNDER_WAY: ReadonlySet<ProposalStatus> = new Set(["queued", "running", "collecting"]);

/** The last proposal for this factory. One that is under way is the last, also when the work of another control plane was brought in since. */
export const latestProposal = (db: ControlPlaneSqlite, factoryId: string): ProposalRun | undefined => {
  const [last] = readProposals(db, {
    where: asked("targetFactoryId", factoryId),
    orderBy: [desc(inArray(factoryRuns.status, [...OPEN_RUN_STATUSES])), desc(sql`${factoryRuns}.rowid`)],
    limit: 1,
  });
  return last && { runId: last.id, status: last.status, instanceId: last.input?.proposer.instanceId ?? "", underWay: UNDER_WAY.has(last.status) };
};

/** Proposals that were answered and whose answer has not been looked at, the oldest first. */
export const proposalsToCollect = (db: ControlPlaneSqlite): ReadonlyArray<ProposalRecord> =>
  readProposals(db, {
    where: and(
      eq(factoryRuns.status, "passed"),
      isNull(banditArms.id),
      notExists(
        db
          .select({ id: factoryEvents.event_id })
          .from(factoryEvents)
          .where(and(eq(factoryEvents.run_id, factoryRuns.id), eq(eventTypeInRun, REFUSED))),
      ),
    ),
    orderBy: [asc(factoryRuns.created_at), asc(factoryRuns.id)],
  });

/** When this arm's instructions for this agent were last worked on, whatever became of it. */
export const lastProposedAt = (db: ControlPlaneSqlite, of: { readonly factoryId: string; readonly armId: string; readonly agent: string }): string | undefined =>
  db
    .select({ at: max(factoryRuns.created_at) })
    .from(factoryRuns)
    .where(and(isProposal, asked("targetFactoryId", of.factoryId), asked("parentArmId", of.armId), asked("agent", of.agent)))
    .get()?.at ?? undefined;

const countProposals = (db: ControlPlaneSqlite, where: SQL): number =>
  db.$count(factoryRuns, and(isProposal, where)).sync();

/** How many proposals were created from `since` on, for whichever factory and however they ended. */
export const countProposalsSince = (db: ControlPlaneSqlite, since: string): number => countProposals(db, gte(factoryRuns.created_at, since));

/** How many proposals there have been for this factory. */
export const countProposalsFor = (db: ControlPlaneSqlite, factoryId: string): number => countProposals(db, asked("targetFactoryId", factoryId));

/** Proposed arms of this factory that nobody has made active or retired. */
export const countUndecidedProposals = (db: ControlPlaneSqlite, factoryId: string): number =>
  db.$count(banditArms, and(eq(banditArms.factory_id, factoryId), eq(banditArms.status, "candidate"), eq(banditArms.optimizer, "gepa"))).sync();

/** What a run has when it has ended with its work done or given up. */
export const ENDING_EVENTS = ["passed", "failed", "rejected"].flatMap((status) => CLOSING_EVENTS[status] ?? []);

/**
 * The factory of an event, for a query of events that a factory has few of. The plus keeps SQLite from the index on
 * factories: these queries are asked all the time, and would go through all that the factory ever did.
 */
const factoryOfEvent = sql`+${factoryEvents.factory_id}`;

/** When a proposal was last made for this factory, or was last looked for and found to have nothing to learn from. */
const lastLookedAt = (db: ControlPlaneSqlite, factoryId: string): string => {
  const made = db.select({ at: max(factoryRuns.created_at) }).from(factoryRuns).where(and(isProposal, asked("targetFactoryId", factoryId))).get()?.at ?? "";
  const skipped =
    db
      .select({ at: max(factoryEvents.occurred_at) })
      .from(factoryEvents)
      .where(and(eq(factoryOfEvent, factoryId), eq(factoryEvents.event_type, "gepa_proposal_skipped")))
      .get()?.at ?? "";
  return made > skipped ? made : skipped;
};

/**
 * How many runs of this factory have finished since a proposal was last made or looked for, up to `most`: there may be
 * a year of them. With the formula of a reward that proposals learn from, how many have had something measured that it
 * counts, by when that was recorded.
 */
export const countRunsSinceProposal = (db: ControlPlaneSqlite, factoryId: string, most: number, reward?: RewardFormula): number =>
  db
    .selectDistinct({ id: factoryEvents.run_id })
    .from(factoryEvents)
    .where(
      and(
        gt(factoryEvents.occurred_at, lastLookedAt(db, factoryId)),
        ...(reward
          ? [eq(factoryOfEvent, factoryId), eq(factoryEvents.event_type, "metric_recorded"), recordedFor(reward)]
          : [eq(factoryEvents.factory_id, factoryId), inArray(factoryEvents.event_type, ENDING_EVENTS)]),
      ),
    )
    .limit(most)
    .all().length;

/** An arm's settings with its role, who made it, and a hash of the settings that ignores the order of keys. */
export const stampArmConfig = (
  config: Schema.JsonObject,
  marks: { readonly role: TwoLevelArmState["role"]; readonly createdBy: string },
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
  readonly parent: Pick<BanditArmRow, "id" | "slug">;
  /** The settings without marks. */
  readonly config: Schema.JsonObject;
  readonly proposal: ArmProposal;
  readonly at: string;
}

/** Add the candidate arm of a proposal run whose answer has not been looked at yet. */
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
