/**
 * GEPA: ask for better instructions for one of a factory's agents, and make a candidate arm of each accepted
 * answer. The asking is a run of the built-in proposal factory, so leases, retries, spend caps and transcripts
 * are those of any run. Nothing here changes an active arm, or makes one active: that is for a person or a
 * benchmark. It takes the switch in config.toml and `improve` on the factory (docs/SETTINGS.md).
 */
import {
  armMisfit,
  ArmProposalSchema,
  type BanditArmRow,
  collectMeasuredEvidence,
  collectProposalEvidence,
  computeParetoFrontier,
  countProposalsFor,
  countProposalsSince,
  countRunsSinceProposal,
  countUndecidedProposals,
  declaredAgents,
  findProposal,
  findProposalByKey,
  insertProposedArm,
  lastProposedAt,
  latestProposal,
  measureArms,
  type ProposalRecord,
  type ProposalStatus,
  proposalsToCollect,
  withInstructions,
} from "@domains/bandit-arms";
import { type FactoryRow, hashRunConfig } from "@domains/factories";
import { appendFactoryEvent, declaredSchemas, entryOutcome, factoryPassMark, findEntry, insertQueuedRootRun, makeFactoryEventEnvelope, sha256Hex } from "@domains/factory-runs";
import { someWorkerOffers } from "@domains/hosts";
import { ACCEPTED_STEP, improveInstructions, optimizerPlugin, Proposal, PROPOSAL_FACTORY_ID, PROPOSAL_QUEUE_ID, type ProposalInput } from "@factorify/optimizer";
import { ensureIntakeQueue } from "@domains/queues";
import { ImproveSchema, type MeasuredLearning, measuredLearning, RewardFormulaSchema } from "@factorify/sdk/factory-settings";
import { workflowKey } from "@factorify/sdk/protocol";
import { agentCapability, choose, type NamedAgent } from "@factorify/sdk/settings";
import { Effect, Option, Result, Schema } from "effect";
import { inTransaction, newHexId, parseJsonObject, utcDayStart } from "@factorify/runtime";
import { checkArmAgents } from "./arm-agents";
import { writeVerticalPlugin } from "./plugins";
import type { ControlPlaneError } from "../platform/schemas";
import { type ControlPlaneDeps, refuse } from "../platform/use-case";

/** What it takes to work out a proposal, which writes nothing. */
export const PLAN_DEPS = ["db", "configStore", "factoryDefinitions", "rubrics", "providerCredentials"] as const;
export const PROPOSAL_DEPS = [...PLAN_DEPS, "arms", "auditLog", "instrumentation", "bus"] as const;
type PlanDeps = Pick<ControlPlaneDeps, (typeof PLAN_DEPS)[number]>;
type ProposalDeps = Pick<ControlPlaneDeps, (typeof PROPOSAL_DEPS)[number]>;
type Db = ControlPlaneDeps["db"];

export const HOW_TO_ENABLE_GEPA = "GEPA is off. Set enabled = true under [gepa] in config.toml and restart the control plane";

const decodeImprove = Schema.decodeUnknownOption(Schema.fromJsonString(ImproveSchema));
const decodeReward = Schema.decodeUnknownOption(Schema.fromJsonString(RewardFormulaSchema));
const decodeArmProposal = Schema.decodeUnknownOption(Schema.fromJsonString(ArmProposalSchema));
const decodeProposal = Schema.decodeUnknownOption(Proposal);
/** A rubric's criteria as `defineFactory` writes them, or as plain sentences. */
const decodeCriteria = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Struct({ id: Schema.String, label: Schema.String })]))),
);

/** What to improve. Without an arm it is the best active one, and without an agent they take turns. */
interface ProposalTarget {
  readonly factoryId: string;
  readonly parentArmId?: string | undefined;
  readonly agent?: string | undefined;
}

interface ProposalRequest extends ProposalTarget {
  /** Asked again with the same key, the same request gets the proposal it got before. */
  readonly idempotencyKey?: string | undefined;
  readonly actor: string;
  readonly now: Date;
  /** Nobody asked for it: it waits until enough runs have finished, and while candidates are undecided. */
  readonly automatic?: boolean;
}

/** Why a proposal waits in the queue, when no worker can carry it out now. */
export const noticeOf = (db: Db, { status, instanceId }: { readonly status: ProposalStatus; readonly instanceId: string }): string | null =>
  status !== "queued" || someWorkerOffers(db.orm, { workflow: workflowKey(improveInstructions), capability: agentCapability(instanceId) })
    ? null
    : `No online worker can ask "${instanceId}", so it waits until one can`;

/** The last proposal for a factory, and why it waits when it does. */
export const lastProposalFor = ({ db }: Pick<ProposalDeps, "db">, factoryId: string) => {
  const last = latestProposal(db.orm, factoryId);
  return last ? { ...last, notice: noticeOf(db, last) } : null;
};

/** The agents whose instructions a factory lets GEPA improve. */
export const improvedAgents = (factory: FactoryRow): ReadonlyArray<string> => Option.getOrUndefined(decodeImprove(factory.improve_json))?.agents ?? [];

/** What a proposed arm changes and why, for whoever decides on it. */
export const proposalOf = (arm: BanditArmRow) =>
  Option.getOrNull(
    Option.map(decodeArmProposal(arm.proposal_json), (proposal) => ({
      ...proposal,
      after: instructionsUnder(parseJsonObject(arm.config_json), { name: proposal.agent }),
    })),
  );

/** The instructions an agent is given under an arm. */
const instructionsUnder = (arm: Schema.JsonObject, agent: NamedAgent): string =>
  Result.match(choose(arm, { agent }), { onFailure: () => "", onSuccess: ({ instructions = "" }) => instructions });

/** What an arm tells an agent now. Its settings and the vertical may both have changed since a proposal was made for it. */
export const toldNow = (factory: FactoryRow | undefined, arm: BanditArmRow | undefined, name: string): string =>
  instructionsUnder(parseJsonObject(arm?.config_json ?? "{}"), declaredAgents(factory?.agents_json ?? "[]").find((agent) => agent.name === name) ?? { name });

/** What the agent of a proposal run answered, once the run had accepted it. Gone when its history has been deleted. */
export const acceptedAnswer = (db: Db, runId: string): Proposal | undefined => {
  const entry = findEntry(db.orm, runId, ACCEPTED_STEP);
  const outcome = entry && entryOutcome(entry);
  return outcome?.ok ? Option.getOrUndefined(decodeProposal(outcome.value)) : undefined;
};

/** The rules the new instructions must respect: the rubric's criteria, and what the factory asks to keep. */
const rulesToKeep = (criteriaJson: string | undefined, keep: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...Option.getOrElse(decodeCriteria(criteriaJson), () => []).map((criterion) => (typeof criterion === "string" ? criterion : criterion.label)),
  ...keep,
];

/** What a factory lets GEPA improve, and how that learns if not from verdicts. Or why it lets it improve nothing. */
const improvementOf = ({ improve_json, reward_json }: Pick<FactoryRow, "improve_json" | "reward_json">) =>
  Option.match(decodeImprove(improve_json), {
    onNone: () => Result.fail('has not opted in. Add improve: { agents: ["<agent>"] } to its definition and load it again'),
    onSome: (improve) => Result.map(measuredLearning(improve, Option.getOrUndefined(decodeReward(reward_json))), (learning) => ({ improve, learning })),
  });

/** What a proposal is planned with, apart from the runs it learns from. */
interface Prepared {
  readonly factory: FactoryRow;
  readonly criteriaJson: string | undefined;
  readonly proposer: ProposalInput["proposer"];
}

/** What a proposal asks, and how many runs it was made from. */
interface Plan {
  readonly input: ProposalInput;
  readonly cohortSize: number;
}

/** Why there is no proposal. It is a conflict when asking again may work without anything having been learnt or changed. */
interface Refusal {
  readonly code: "bad_request" | "not_found" | "conflict";
  readonly message: string;
  /** How many runs were compared, if it came to that. */
  readonly cohortSize: number | null;
}
const no = (code: Refusal["code"], message: string, cohortSize: number | null = null): Refusal => ({ code, message, cohortSize });
const notYet = (message: string, cohortSize?: number): Refusal => no("conflict", message, cohortSize);

/** Whether GEPA is on, whom it asks, and what the factory's rubric says. */
const prepare = (deps: PlanDeps, factoryId: string): Effect.Effect<Prepared | Refusal, ControlPlaneError> =>
  Effect.gen(function* () {
    const { enabled, provider, model, reasoning } = deps.configStore.getConfig().gepa;
    if (!enabled) return no("bad_request", HOW_TO_ENABLE_GEPA);
    const factory = yield* deps.factoryDefinitions.find(factoryId);
    if (!factory) return no("not_found", `There is no factory "${factoryId}"`);

    const providers = yield* deps.providerCredentials.listProviders();
    const proposer = providers.find(({ providerId }) => providerId === provider);
    if (!proposer) return no("bad_request", `[gepa] provider = "${provider}" is not one of the providers that are set up`);
    if (!proposer.enabled) return no("bad_request", `[gepa] provider = "${provider}" is turned off. Turn it on under Providers, or name another`);
    const settings = { provider, ...(model ? { model } : {}), ...(reasoning ? { reasoning } : {}) };
    const chosen = yield* checkArmAgents([], settings, providers).pipe(
      Effect.andThen(Effect.fromResult(choose(settings, {}))),
      Effect.result,
    );
    if (Result.isFailure(chosen)) return no("bad_request", `[gepa] in config.toml cannot be used: ${chosen.failure}`);
    const criteriaJson = (yield* deps.rubrics.list()).find(({ id }) => id === factory.default_rubric_id)?.criteria_json;
    return { factory, criteriaJson, proposer: chosen.success.choice };
  });

interface Learner {
  readonly factoryId: string;
  readonly arm: { readonly id: string; readonly slug: string };
  readonly agent: string;
  readonly maxTraces: number;
  readonly passMark: number;
  readonly learning: MeasuredLearning | undefined;
}

/** What an agent can learn from the runs of an arm and when the newest of it came up, or why it has nothing to learn from. */
const lessonsFor = (orm: Db["orm"], { passMark, learning, ...of }: Learner) => {
  const nothing = (why: string, cohortSize: number) => no("bad_request", `"${of.agent}" has nothing to learn from: ${why}`, cohortSize);
  if (!learning) {
    const { newestLessonAt, ...evidence } = collectProposalEvidence(orm, { ...of, passMark });
    if (newestLessonAt === undefined) return nothing(`no recent run of arm "${of.arm.slug}" was turned down, sent back or marked bad`, 0);
    return { evidence, newestLessonAt, cohortSize: evidence.traces.length + evidence.goodExamples.length };
  }
  const found = collectMeasuredEvidence(orm, { ...of, learning });
  const { cohortSize } = found;
  if (found.kind === "not_enough_runs") return notYet(`${cohortSize} of ${learning.minRuns} runs measured for arm "${of.arm.slug}"`, cohortSize);
  if (found.kind === "nothing_to_learn") return nothing(found.reason, cohortSize);
  const { traces, goodExamples, newestLessonAt } = found;
  return { evidence: { traces, goodExamples, learnFrom: "reward" as const }, newestLessonAt, cohortSize };
};

/** Everything that decides whether there is a proposal, and its input. It only reads: the one who creates the run holds the write lock. */
const planProposal = (
  { db, configStore }: Pick<PlanDeps, "db" | "configStore">,
  { factory, criteriaJson, proposer }: Prepared,
  { parentArmId, agent: wanted, now, automatic = false }: Omit<ProposalRequest, "actor">,
): Plan | Refusal => {
  const { orm } = db;
  const { maxPerDay, maxOpenCandidates, maxTraces } = configStore.getConfig().gepa;
  const opted = improvementOf(factory);
  if (Result.isFailure(opted)) return no("bad_request", `Factory "${factory.id}" ${opted.failure}`);
  const { improve, learning } = opted.success;

  const last = lastProposalFor({ db }, factory.id);
  if (last?.underWay) return notYet(`A proposal for "${factory.id}" is under way already: run ${last.runId}${last.notice === null ? "" : `. ${last.notice}`}`);
  if (countProposalsSince(orm, utcDayStart(now)) >= maxPerDay) {
    return notYet(`Today's ${maxPerDay} proposals have been made (max_per_day under [gepa] in config.toml, by UTC day)`);
  }
  if (automatic && countUndecidedProposals(orm, factory.id) >= maxOpenCandidates) return notYet(`"${factory.id}" has ${maxOpenCandidates} undecided candidates`);

  if (wanted !== undefined && !improve.agents.includes(wanted)) {
    return no("bad_request", `improve.agents of "${factory.id}" does not list "${wanted}". It lists: ${improve.agents.join(", ") || "none"}`);
  }
  const agents = declaredAgents(factory.agents_json).filter(({ name }) => improve.agents.includes(name) && (wanted === undefined || name === wanted));

  const passMark = factoryPassMark(orm, factory.id);
  const arms = measureArms(orm, factory.id, passMark);
  const parent =
    parentArmId === undefined
      ? (arms.find(({ armId }) => armId === computeParetoFrontier(arms)[0]?.armId) ?? arms.find(({ status }) => status === "active"))
      : arms.find(({ armId }) => armId === parentArmId);
  if (!parent) {
    return parentArmId === undefined
      ? no("bad_request", `Factory "${factory.id}" has no active arm to improve`)
      : no("not_found", `Factory "${factory.id}" has no arm "${parentArmId}"`);
  }
  // Every run of its child would fail as its own do, so nobody pays for one.
  const misfit = armMisfit(declaredSchemas(factory.payload_schema_json), parseJsonObject(parent.config_json));
  if (misfit !== undefined) return no("bad_request", `The arm "${parent.slug}" does not fit the settings of "${factory.id}": ${misfit}. Retire it, and improve one that fits`);

  const planFor = (agent: NamedAgent): Plan | Refusal => {
    const of = { factoryId: factory.id, arm: { id: parent.armId, slug: parent.slug }, agent: agent.name };
    const found = lessonsFor(orm, { ...of, maxTraces, passMark, learning });
    if ("code" in found) return found;
    const { evidence, newestLessonAt, cohortSize } = found;
    // A person may want another answer to the same question; nobody else pays for one twice.
    if (automatic && newestLessonAt <= (lastProposedAt(orm, { ...of, armId: parent.armId }) ?? "")) {
      return no("bad_request", `"${agent.name}" has nothing new to learn from since the last proposal for it under arm "${parent.slug}"`, cohortSize);
    }
    const instructions = instructionsUnder(parseJsonObject(parent.config_json), agent);
    const keep = rulesToKeep(criteriaJson, improve.keep ?? []);
    return { input: { targetFactoryId: factory.id, parentArmId: parent.armId, agent: agent.name, instructions, keep, ...evidence, proposer }, cohortSize };
  };
  // The agents take turns. One with nothing to learn from leaves its turn to the next.
  const turn = countProposalsFor(orm, factory.id) % Math.max(1, agents.length);
  let refusal: Refusal | undefined;
  for (const agent of [...agents.slice(turn), ...agents.slice(0, turn)]) {
    const plan = planFor(agent);
    if ("input" in plan) return plan;
    refusal ??= plan;
  }
  return refusal ?? no("bad_request", `improve.agents of "${factory.id}" names no agent that the factory declares`);
};

/** What `propose` would send now, or why it would refuse. */
export const previewProposal = (deps: PlanDeps, target: ProposalTarget, now: Date) =>
  Effect.gen(function* () {
    const prepared = yield* prepare(deps, target.factoryId);
    const plan = "code" in prepared ? prepared : planProposal(deps, prepared, { ...target, now });
    if ("code" in plan) {
      const { code, message, cohortSize } = plan;
      return { canPropose: false as const, refusal: { code, message, later: code === "conflict" }, cohortSize };
    }
    const { targetFactoryId: factoryId, learnFrom, ...input } = plan.input;
    const notice = noticeOf(deps.db, { status: "queued", instanceId: input.proposer.instanceId });
    return { canPropose: true as const, factoryId, ...input, mode: learnFrom ?? ("score" as const), cohortSize: plan.cohortSize, notice };
  });

/** A key that a request was given, and a hash of the request, by which another one under the same key is told. */
interface Idempotency {
  readonly key: string;
  readonly requestSha256: string;
}

/** What whoever asked is told of a proposal, the first time and when they ask again. */
const answerOf = (
  db: Db,
  { runId, status, input }: { readonly runId: string; readonly status: ProposalStatus; readonly input: ProposalInput },
  made: { readonly created: boolean; readonly cohortSize: number | null },
) => ({
  proposalId: runId,
  runId,
  status,
  factoryId: input.targetFactoryId,
  parentArmId: input.parentArmId,
  agent: input.agent,
  learntFromRuns: input.traces.length,
  ...made,
  notice: noticeOf(db, { status, instanceId: input.proposer.instanceId }),
});

/** The proposal that this key was given before, or a refusal when that was for another request. */
const madeBefore = (db: Db, { key, requestSha256 }: Idempotency) => {
  const proposal = findProposalByKey(db.orm, key);
  if (!proposal) return undefined;
  const { id: runId, status, input } = proposal;
  return input && proposal.requestSha256 === requestSha256
    ? answerOf(db, { runId, status, input }, { created: false, cohortSize: null })
    : no("conflict", `The idempotency key "${key}" was already used for a different proposal request`);
};

/** Queue the run that carries the proposal out, with its factory and queue. Joins the caller's transaction. */
const insertProposalRun = ({ db }: ProposalDeps, input: ProposalInput, now: Date, idempotency: Idempotency | undefined) => {
  const runId = newHexId("run_gepa");
  const runConfig = { ...input, factoryId: PROPOSAL_FACTORY_ID, armId: "default", priority: "normal", schemaVersion: "1.0.0" };
  const runConfigSha256 = hashRunConfig(runConfig);
  const inputSha256 = sha256Hex(JSON.stringify(input));
  ensureIntakeQueue(db.orm, { id: PROPOSAL_QUEUE_ID, maxConcurrency: 1, updatedAt: now.toISOString() });
  writeVerticalPlugin(db, optimizerPlugin);
  insertQueuedRootRun(db.orm, {
    id: runId,
    factoryId: PROPOSAL_FACTORY_ID,
    queueId: PROPOSAL_QUEUE_ID,
    armId: "default",
    title: `Better instructions for ${input.agent} in ${input.targetFactoryId}`,
    inputSha256,
    priority: "normal",
    manifestJson: JSON.stringify({
      runId,
      factoryId: PROPOSAL_FACTORY_ID,
      armId: "default",
      inputSha256,
      runConfig,
      runConfigSha256,
      config: {},
      payload: input,
      proposalIdempotency: idempotency,
    }),
    createdAt: now.toISOString(),
  });
  return { runId, runConfigSha256 };
};

/** Make a proposal, or say why there is none. The key and the limits are checked in the transaction that creates the run. */
const propose = (deps: ProposalDeps, request: ProposalRequest) =>
  Effect.gen(function* () {
    const { factoryId, agent = null, parentArmId = null, actor, now } = request;
    const key = request.idempotencyKey?.trim();
    if (key === "") return no("bad_request", "idempotencyKey must not be empty");
    const idempotency = key === undefined ? undefined : { key, requestSha256: sha256Hex(JSON.stringify({ factoryId, agent, parentArmId })) };
    // Whoever asks again is answered, whether or not a new proposal could be made.
    const before = idempotency && madeBefore(deps.db, idempotency);
    if (before) return before;
    const prepared = yield* prepare(deps, factoryId);
    if ("code" in prepared) return prepared;

    const made = yield* inTransaction(deps.db.orm, () => {
      const meanwhile = idempotency && madeBefore(deps.db, idempotency);
      if (meanwhile) return meanwhile;
      const plan = planProposal(deps, prepared, request);
      return "code" in plan ? plan : { ...plan, ...insertProposalRun(deps, plan.input, now, idempotency) };
    });
    if (!("input" in made)) return made;

    const { runId, runConfigSha256, input, cohortSize } = made;
    const answer = answerOf(deps.db, { runId, status: "queued", input }, { created: true, cohortSize });
    const { learntFromRuns } = answer;
    yield* deps.auditLog.record({
      actor,
      action: "gepa.triggered",
      resourceType: "gepa",
      resourceId: runId,
      detail: { factoryId, parentArmId: input.parentArmId, agent: input.agent, learntFromRuns },
    });
    yield* deps.instrumentation.emit({
      eventType: "run_created",
      actor,
      runId,
      factoryId: PROPOSAL_FACTORY_ID,
      queueId: PROPOSAL_QUEUE_ID,
      payload: { armId: "default", priority: "normal", runConfigSha256, targetFactoryId: factoryId },
    });
    deps.bus.emit("queue.pushed", { queueId: PROPOSAL_QUEUE_ID, count: 1 });
    return answer;
  });

/** Ask for a proposal now. Fails with what to switch on, or with why there can be none at the moment. */
export const requestProposal = (deps: ProposalDeps, request: ProposalRequest) =>
  Effect.flatMap(propose(deps, request), (made) => ("code" in made ? Effect.fail(refuse(made.code, made.message)) : Effect.succeed(made)));

/** The arm that a proposal asks for, or why it gets none. */
const armOfProposal = (deps: ProposalDeps, { id: runId, input }: ProposalRecord) =>
  Effect.gen(function* () {
    const answer = acceptedAnswer(deps.db, runId);
    if (!input || !answer) return yield* Effect.fail("The run holds no accepted answer");

    const { targetFactoryId: factoryId, parentArmId, agent, instructions: before } = input;
    const factory = yield* deps.factoryDefinitions.find(factoryId);
    if (!factory) return yield* Effect.fail(`The factory "${factoryId}" is gone`);
    if (!improvedAgents(factory).includes(agent)) return yield* Effect.fail(`"${factoryId}" no longer asks for improvements to "${agent}"`);
    const parent = (yield* deps.arms.list(factoryId)).find(({ id }) => id === parentArmId);
    if (!parent) return yield* Effect.fail(`The parent arm "${parentArmId}" is gone`);

    const config = withInstructions(parseJsonObject(parent.config_json), agent, answer.instructions);
    const providers = yield* deps.providerCredentials.listProviders();
    yield* checkArmAgents(declaredAgents(factory.agents_json), config, providers);
    const misfit = armMisfit(declaredSchemas(factory.payload_schema_json), config);
    if (misfit !== undefined) return yield* Effect.fail(`Its parent, the arm "${parent.slug}", does not fit the settings of "${factoryId}": ${misfit}`);
    return { factoryId, parent, config, proposal: { runId, agent, diagnosis: answer.diagnosis, before } };
  });

/**
 * Make a candidate arm of each finished proposal. A proposal that cannot become one is recorded as refused,
 * so that it is looked at once.
 */
const collectProposals = (deps: ProposalDeps, now: Date): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const at = now.toISOString();
    for (const answered of proposalsToCollect(deps.db.orm)) {
      const runId = answered.id;
      const found = yield* armOfProposal(deps, answered).pipe(Effect.catch((why) => (typeof why === "string" ? Effect.succeed({ refused: why }) : Effect.fail(why))));
      const event = yield* inTransaction(deps.db.orm, (tx) => {
        // Another control plane on this database may have settled it meanwhile.
        if (findProposal(tx, runId)?.status !== "collecting") return undefined;
        const record = (of: Pick<Parameters<typeof makeFactoryEventEnvelope>[0], "eventType" | "factoryId" | "payload">) =>
          appendFactoryEvent(tx, makeFactoryEventEnvelope({ ...of, actor: "system:gepa", runId, occurredAt: at })).event;
        if ("refused" in found) return record({ eventType: "gepa_candidate_refused", payload: { reason: found.refused } });
        const { factoryId, parent, proposal } = found;
        const added = insertProposedArm(tx, { ...found, at });
        return record({ eventType: "gepa_candidate_created", factoryId, payload: { ...added, parentArmId: parent.id, agent: proposal.agent } });
      });
      if (!event) continue;
      deps.instrumentation.announce(event);
      if (!("refused" in found)) deps.bus.emit("gepa.candidate_created", { factoryId: found.factoryId, runId });
    }
  });

/** Ask for a proposal for each factory that has enough new runs. One with nothing to learn from is left until it has as many again. */
const proposeByItself = (deps: ProposalDeps, now: Date): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const { everyRuns } = deps.configStore.getConfig().gepa;
    if (everyRuns === 0) return;
    for (const factory of yield* deps.factoryDefinitions.list()) {
      const { id } = factory;
      const opted = improvementOf(factory);
      if (Result.isFailure(opted) || countRunsSinceProposal(deps.db.orm, id, opted.success.learning?.formula) < everyRuns) continue;
      const made = yield* propose(deps, { factoryId: id, actor: "system:gepa", now, automatic: true });
      if ("code" in made && made.code !== "conflict") {
        yield* deps.instrumentation.emit({ eventType: "gepa_proposal_skipped", actor: "system:gepa", factoryId: id, occurredAt: now.toISOString(), payload: { reason: made.message } });
      }
    }
  });

/** What GEPA does by itself. Nothing at all while it is off. */
export const sweepProposals = (deps: ProposalDeps, now: Date): Effect.Effect<void, ControlPlaneError> =>
  deps.configStore.getConfig().gepa.enabled ? Effect.andThen(collectProposals(deps, now), proposeByItself(deps, now)) : Effect.void;
