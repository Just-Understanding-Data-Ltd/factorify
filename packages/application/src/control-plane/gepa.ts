/**
 * GEPA: ask for better instructions for one of a factory's agents, and make a candidate arm of each accepted
 * answer. The asking is a run of the built-in proposal factory, so leases, retries, spend caps and transcripts
 * are those of any run. Nothing here changes an active arm, or makes one active: that is for a person or a
 * benchmark. It takes the switch in config.toml and `improve` on the factory (docs/SETTINGS.md).
 */
import {
  ArmProposalSchema,
  collectProposalEvidence,
  collectRewardProposalEvidence,
  computeParetoFrontier,
  countProposalsFor,
  countProposalsSince,
  countRewardRunsSinceProposal,
  countRunsSinceProposal,
  countUndecidedProposals,
  insertProposedArm,
  lastProposedAt,
  latestProposal,
  measureArms,
  unsettledProposals,
  withInstructions,
} from "@factorify/bandit-arms";
import { hashRunConfig } from "@factorify/factories";
import { appendFactoryEvent, entryOutcome, factoryPassMark, findEntry, insertQueuedRootRun, makeFactoryEventEnvelope, rewardMetricKeys, sha256Hex } from "@factorify/factory-runs";
import { someWorkerOffers } from "@factorify/hosts";
import { ACCEPTED_STEP, improveInstructions, optimizerPlugin, promptChars, Proposal, PROPOSAL_FACTORY_ID, PROPOSAL_QUEUE_ID, ProposalInput } from "@factorify/optimizer";
import { ensureIntakeQueue } from "@factorify/queues";
import { type Improve, ImproveSchema, resolveLearnFrom, type RewardFormula, RewardFormulaSchema } from "@factorify/sdk/factory-settings";
import { workflowKey } from "@factorify/sdk/protocol";
import { agentCapability, choose, type NamedAgent } from "@factorify/sdk/settings";
import { Effect, Option, Result, Schema } from "effect";
import { newHexId, parseJsonObject } from "@factorify/runtime";
import { checkArmAgents, declaredAgents } from "./arm-agents";
import type { BanditArmRow, FactoryRow } from "./db/rows";
import { writeVerticalPlugin } from "./plugins";
import { ControlPlaneError } from "./schemas";
import { type ControlPlaneDeps, fromDomainError } from "./use-case";

export const PROPOSAL_DEPS = ["db", "configStore", "telRepo", "enterpriseRepo", "instrumentation", "providerCredentials", "bus"] as const;
type ProposalDeps = Pick<ControlPlaneDeps, (typeof PROPOSAL_DEPS)[number]>;

export const HOW_TO_ENABLE_GEPA = "GEPA is off. Set enabled = true under [gepa] in config.toml and restart the control plane";

const decodeImprove = Schema.decodeUnknownOption(Schema.fromJsonString(ImproveSchema));
const decodeReward = Schema.decodeUnknownOption(Schema.fromJsonString(RewardFormulaSchema));
const decodeInput = Schema.decodeUnknownOption(Schema.fromJsonString(ProposalInput));
const decodeArmProposal = Schema.decodeUnknownOption(Schema.fromJsonString(ArmProposalSchema));
const decodeProposal = Schema.decodeUnknownOption(Proposal);
/** A rubric's criteria as `defineFactory` writes them, or as plain sentences. */
const decodeCriteria = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Struct({ id: Schema.String, label: Schema.String })]))),
);

/** Why no proposal was made. `later`: asking again may work without anything having been learnt or changed. */
interface Refusal {
  readonly code: "bad_request" | "not_found" | "conflict";
  readonly message: string;
  readonly later?: true;
}
const refuse = (code: Refusal["code"], message: string): Refusal => ({ code, message });
const notYet = (message: string): Refusal => ({ code: "conflict", message, later: true });

interface ProposalRequest {
  readonly factoryId: string;
  readonly parentArmId?: string | undefined;
  readonly agent?: string | undefined;
  readonly actor: string;
  readonly now: Date;
  /** Nobody asked for it: it waits until enough runs have finished, and while candidates are undecided. */
  readonly automatic?: boolean;
}

interface AskedProposal {
  readonly runId: string;
  readonly factoryId: string;
  readonly parentArmId: string;
  readonly agent: string;
  readonly learntFromRuns: number;
  /** Why the run waits, when no worker can carry it out now. */
  readonly notice: string | null;
}

const noticeOf = (db: ProposalDeps["db"], instanceId: string): string | null =>
  someWorkerOffers(db.orm, { workflow: workflowKey(improveInstructions), capability: agentCapability(instanceId) })
    ? null
    : `No online worker can ask "${instanceId}", so it waits until one can`;

/** The last proposal for a factory, and why it waits when it does. */
export const lastProposalFor = ({ db }: Pick<ProposalDeps, "db">, factoryId: string) => {
  const last = latestProposal(db.orm, PROPOSAL_FACTORY_ID, factoryId);
  return last ? { ...last, notice: last.status === "queued" ? noticeOf(db, last.instanceId) : null } : null;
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

/** The rules the new instructions must respect: the rubric's criteria, and what the factory asks to keep. */
const rulesToKeep = (criteriaJson: string | undefined, keep: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...Option.getOrElse(decodeCriteria(criteriaJson), () => []).map((criterion) => (typeof criterion === "string" ? criterion : criterion.label)),
  ...keep,
];

/** How many qualifying runs (finished runs, or runs receiving a reward metric in reward mode) arrived since the last proposal or skip. */
const runsSinceLastProposal = (
  db: ProposalDeps["db"],
  factoryId: string,
  improve: Improve,
  reward: RewardFormula | undefined,
): number => {
  if (improve.learnFrom?.by === "reward") {
    return reward ? countRewardRunsSinceProposal(db.orm, PROPOSAL_FACTORY_ID, factoryId, rewardMetricKeys(reward)) : 0;
  }
  return countRunsSinceProposal(db.orm, PROPOSAL_FACTORY_ID, factoryId);
};

/** Everything that decides whether there is a proposal, and its input. Reads only; the caller holds the write lock. */
const planProposal = (
  { db, configStore }: ProposalDeps,
  factory: FactoryRow,
  criteriaJson: string | undefined,
  proposer: ProposalInput["proposer"],
  { parentArmId, agent: wanted, now, automatic = false }: ProposalRequest,
): Refusal | ProposalInput => {
  const { orm } = db;
  const { everyRuns, maxPerDay, maxOpenCandidates, maxTraces } = configStore.getConfig().gepa;
  const improve = Option.getOrUndefined(decodeImprove(factory.improve_json));
  if (!improve) return refuse("bad_request", `Factory "${factory.id}" has not opted in. Add improve: { agents: ["<agent>"] } to its definition and load it again`);
  const reward = Option.getOrUndefined(decodeReward(factory.reward_json));
  if (improve.learnFrom?.by === "reward" && (!reward || reward.metrics.length === 0)) {
    return refuse("bad_request", `Factory "${factory.id}" sets improve.learnFrom to learn from reward, but its reward has no metrics`);
  }

  const last = lastProposalFor({ db }, factory.id);
  if (last?.underWay) return notYet(`A proposal for "${factory.id}" is under way already: run ${last.runId}${last.notice === null ? "" : `. ${last.notice}`}`);
  if (countProposalsSince(orm, PROPOSAL_FACTORY_ID, `${now.toISOString().slice(0, 10)}T00:00:00.000Z`) >= maxPerDay) {
    return notYet(`Today's ${maxPerDay} proposals have been made (max_per_day under [gepa] in config.toml, by UTC day)`);
  }
  if (automatic) {
    if (countUndecidedProposals(orm, factory.id) >= maxOpenCandidates) return notYet(`"${factory.id}" has ${maxOpenCandidates} undecided candidates`);
    if (runsSinceLastProposal(db, factory.id, improve, reward) < everyRuns) {
      return notYet(
        improve.learnFrom?.by === "reward"
          ? `Fewer than ${everyRuns} runs have received a reward metric since the last proposal`
          : `Fewer than ${everyRuns} runs have finished since the last proposal`,
      );
    }
  }

  if (wanted !== undefined && !improve.agents.includes(wanted)) {
    return refuse("bad_request", `improve.agents of "${factory.id}" does not list "${wanted}". It lists: ${improve.agents.join(", ") || "none"}`);
  }
  const candidates = declaredAgents(factory.agents_json).filter(({ name }) => improve.agents.includes(name) && (wanted === undefined || name === wanted));
  const agent = candidates[countProposalsFor(orm, PROPOSAL_FACTORY_ID, factory.id) % Math.max(1, candidates.length)];
  if (!agent) return refuse("bad_request", `improve.agents of "${factory.id}" names no agent that the factory declares`);

  const passMark = factoryPassMark(orm, factory.id);
  const arms = measureArms(orm, factory.id, passMark);
  const parent =
    parentArmId === undefined
      ? (arms.find(({ armId }) => armId === computeParetoFrontier(arms)[0]?.armId) ?? arms.find(({ status }) => status === "active"))
      : arms.find(({ armId }) => armId === parentArmId);
  if (!parent) {
    return parentArmId === undefined
      ? refuse("bad_request", `Factory "${factory.id}" has no active arm to improve`)
      : refuse("not_found", `Factory "${factory.id}" has no arm "${parentArmId}"`);
  }

  if (improve.learnFrom?.by === "reward" && reward) {
    const resolved = resolveLearnFrom(improve.learnFrom);
    const collected = collectRewardProposalEvidence(orm, {
      factoryId: factory.id,
      arm: { id: parent.armId, slug: parent.slug },
      agent: agent.name,
      formula: reward,
      learnFrom: resolved,
      maxTraces,
      sizeOf: promptChars,
    });
    if (collected.kind === "not_enough_runs") {
      return notYet(`${collected.measured} of ${collected.required} runs measured for arm "${parent.slug}"`);
    }
    if (collected.kind === "nothing_to_learn") {
      return refuse("bad_request", collected.reason);
    }
    if (automatic && collected.newestLessonAt <= (lastProposedAt(orm, PROPOSAL_FACTORY_ID, { factoryId: factory.id, armId: parent.armId, agent: agent.name }) ?? "")) {
      return refuse("bad_request", `There is nothing new to learn from since the last proposal for "${agent.name}" under arm "${parent.slug}"`);
    }
    return {
      targetFactoryId: factory.id,
      parentArmId: parent.armId,
      agent: agent.name,
      instructions: instructionsUnder(parseJsonObject(parent.config_json), agent),
      keep: rulesToKeep(criteriaJson, improve.keep ?? []),
      traces: collected.traces,
      goodExamples: collected.goodExamples,
      learnFrom: "reward",
      proposer,
    };
  }

  const { newestLessonAt, ...evidence } = collectProposalEvidence(orm, {
    factoryId: factory.id,
    arm: { id: parent.armId, slug: parent.slug },
    agent: agent.name,
    passMark,
    maxTraces,
    sizeOf: promptChars,
  });
  if (newestLessonAt === undefined) {
    return refuse("bad_request", `There is nothing to learn from: no recent run of arm "${parent.slug}" was turned down, sent back or marked bad`);
  }
  // A person may want another answer to the same question; nobody else pays for one twice.
  if (automatic && newestLessonAt <= (lastProposedAt(orm, PROPOSAL_FACTORY_ID, { factoryId: factory.id, armId: parent.armId, agent: agent.name }) ?? "")) {
    return refuse("bad_request", `There is nothing new to learn from since the last proposal for "${agent.name}" under arm "${parent.slug}"`);
  }
  return {
    targetFactoryId: factory.id,
    parentArmId: parent.armId,
    agent: agent.name,
    instructions: instructionsUnder(parseJsonObject(parent.config_json), agent),
    keep: rulesToKeep(criteriaJson, improve.keep ?? []),
    ...evidence,
    proposer,
  };
};

/** Queue the run that carries the proposal out, with its factory and queue. Joins the caller's transaction. */
const insertProposalRun = ({ db }: ProposalDeps, input: ProposalInput, now: Date) => {
  const runId = newHexId("run_gepa");
  const runConfig = { ...input, factoryId: PROPOSAL_FACTORY_ID, armId: "default", priority: "normal", schemaVersion: "1.0.0" };
  const runConfigSha256 = hashRunConfig(runConfig);
  const inputSha256 = sha256Hex(JSON.stringify(input));
  ensureIntakeQueue(db.orm, { id: PROPOSAL_QUEUE_ID, maxConcurrency: 1, cwnd: 1, ssthresh: 1, updatedAt: now.toISOString() });
  writeVerticalPlugin(db, optimizerPlugin);
  insertQueuedRootRun(db.orm, {
    id: runId,
    factoryId: PROPOSAL_FACTORY_ID,
    queueId: PROPOSAL_QUEUE_ID,
    armId: "default",
    title: `Better instructions for ${input.agent} in ${input.targetFactoryId}`,
    inputSha256,
    priority: "normal",
    manifestJson: JSON.stringify({ runId, factoryId: PROPOSAL_FACTORY_ID, armId: "default", inputSha256, runConfig, runConfigSha256, config: {}, payload: input }),
    createdAt: now.toISOString(),
  });
  return { runId, runConfigSha256 };
};

/** Make a proposal, or say why there is none. The limits are checked in the transaction that creates the run. */
const propose = (deps: ProposalDeps, request: ProposalRequest): Effect.Effect<Refusal | AskedProposal, ControlPlaneError> =>
  Effect.gen(function* () {
    const { enabled, provider, model, reasoning } = deps.configStore.getConfig().gepa;
    if (!enabled) return refuse("bad_request", HOW_TO_ENABLE_GEPA);
    const factory = yield* deps.telRepo.getFactory(request.factoryId);
    if (!factory) return refuse("not_found", `There is no factory "${request.factoryId}"`);

    const providers = yield* deps.providerCredentials.listProviders().pipe(Effect.mapError(fromDomainError));
    const proposer = providers.find(({ providerId }) => providerId === provider);
    if (!proposer) return refuse("bad_request", `[gepa] provider = "${provider}" is not one of the providers that are set up`);
    if (!proposer.enabled) return refuse("bad_request", `[gepa] provider = "${provider}" is turned off. Turn it on under Providers, or name another`);
    const settings = { provider, ...(model ? { model } : {}), ...(reasoning ? { reasoning } : {}) };
    const chosen = yield* checkArmAgents([], settings, providers).pipe(
      Effect.andThen(Effect.fromResult(choose(settings, {}))),
      Effect.result,
    );
    if (Result.isFailure(chosen)) return refuse("bad_request", `[gepa] in config.toml cannot be used: ${chosen.failure}`);

    const criteriaJson = (yield* deps.telRepo.listRubrics()).find(({ id }) => id === factory.default_rubric_id)?.criteria_json;
    const made = yield* deps.db.withImmediateTx(() => {
      const input = planProposal(deps, factory, criteriaJson, chosen.success.choice, request);
      return "code" in input ? input : { input, ...insertProposalRun(deps, input, request.now) };
    });
    if ("code" in made) return made;

    const { runId, runConfigSha256, input } = made;
    const asked = { factoryId: factory.id, parentArmId: input.parentArmId, agent: input.agent, learntFromRuns: input.traces.length };
    yield* deps.enterpriseRepo.recordAudit({ actor: request.actor, action: "gepa.triggered", resourceType: "gepa", resourceId: runId, detail: asked });
    yield* deps.instrumentation.emit({
      eventType: "run_created",
      actor: request.actor,
      runId,
      factoryId: PROPOSAL_FACTORY_ID,
      queueId: PROPOSAL_QUEUE_ID,
      payload: { armId: "default", priority: "normal", runConfigSha256, targetFactoryId: factory.id },
    });
    deps.bus.emit("queue.pushed", { queueId: PROPOSAL_QUEUE_ID, count: 1 });
    return { runId, ...asked, notice: noticeOf(deps.db, input.proposer.instanceId) };
  });

/** Ask for a proposal now. Fails with what to switch on, or with why there can be none at the moment. */
export const requestProposal = (deps: ProposalDeps, request: ProposalRequest): Effect.Effect<AskedProposal, ControlPlaneError> =>
  Effect.flatMap(propose(deps, request), (made) =>
    "code" in made ? Effect.fail(new ControlPlaneError({ code: made.code, message: made.message })) : Effect.succeed(made),
  );

/** The arm that a proposal run asks for, or why it gets none. */
const armOfProposal = (deps: ProposalDeps, { runId, payloadJson }: { readonly runId: string; readonly payloadJson: string }) =>
  Effect.gen(function* () {
    const input = Option.getOrUndefined(decodeInput(payloadJson));
    const entry = findEntry(deps.db.orm, runId, ACCEPTED_STEP);
    const outcome = entry && entryOutcome(entry);
    const answer = outcome?.ok ? Option.getOrUndefined(decodeProposal(outcome.value)) : undefined;
    if (!input || !answer) return yield* Effect.fail("The run holds no accepted answer");

    const { targetFactoryId: factoryId, parentArmId, agent, instructions: before } = input;
    const factory = yield* deps.telRepo.getFactory(factoryId);
    if (!factory) return yield* Effect.fail(`The factory "${factoryId}" is gone`);
    if (!improvedAgents(factory).includes(agent)) return yield* Effect.fail(`"${factoryId}" no longer asks for improvements to "${agent}"`);
    const parent = (yield* deps.telRepo.listBanditArms(factoryId)).find(({ id }) => id === parentArmId);
    if (!parent) return yield* Effect.fail(`The parent arm "${parentArmId}" is gone`);

    const config = withInstructions(parseJsonObject(parent.config_json), agent, answer.instructions);
    const providers = yield* deps.providerCredentials.listProviders().pipe(Effect.mapError(fromDomainError));
    yield* checkArmAgents(declaredAgents(factory.agents_json), config, providers);
    return { factoryId, parent, config, proposal: { runId, agent, diagnosis: answer.diagnosis, before } };
  });

/**
 * Make a candidate arm of each finished proposal. A proposal that cannot become one is recorded as refused,
 * so that it is looked at once.
 */
const collectProposals = (deps: ProposalDeps, now: Date): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const at = now.toISOString();
    for (const run of unsettledProposals(deps.db.orm, PROPOSAL_FACTORY_ID)) {
      const found = yield* armOfProposal(deps, run).pipe(Effect.catch((why) => (typeof why === "string" ? Effect.succeed({ refused: why }) : Effect.fail(why))));
      const event = yield* deps.db.withImmediateTx(() => {
        const record = (of: Pick<Parameters<typeof makeFactoryEventEnvelope>[0], "eventType" | "factoryId" | "payload">) =>
          appendFactoryEvent(deps.db.orm, makeFactoryEventEnvelope({ ...of, actor: "system:gepa", runId: run.runId, occurredAt: at })).event;
        if ("refused" in found) return record({ eventType: "gepa_candidate_refused", payload: { reason: found.refused } });
        const { factoryId, parent, proposal } = found;
        const added = insertProposedArm(deps.db.orm, { ...found, at });
        // Without one, another pass made it first.
        return added && record({ eventType: "gepa_candidate_created", factoryId, payload: { ...added, parentArmId: parent.id, agent: proposal.agent } });
      });
      if (!event) continue;
      deps.instrumentation.announce(event);
      if (!("refused" in found)) deps.bus.emit("gepa.candidate_created", { factoryId: found.factoryId, runId: run.runId });
    }
  });

/** Ask for a proposal for each factory that has enough new runs. One with nothing to learn from is left until it has as many again. */
const proposeByItself = (deps: ProposalDeps, now: Date): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const { everyRuns } = deps.configStore.getConfig().gepa;
    if (everyRuns === 0) return;
    for (const { id, improve_json, reward_json } of yield* deps.telRepo.listFactories()) {
      const improve = Option.getOrUndefined(decodeImprove(improve_json));
      if (!improve) continue;
      const reward = Option.getOrUndefined(decodeReward(reward_json));
      if (runsSinceLastProposal(deps.db, id, improve, reward) < everyRuns) continue;
      const made = yield* propose(deps, { factoryId: id, actor: "system:gepa", now, automatic: true });
      if ("code" in made && made.later !== true) {
        yield* deps.instrumentation.emit({ eventType: "gepa_proposal_skipped", actor: "system:gepa", factoryId: id, occurredAt: now.toISOString(), payload: { reason: made.message } });
      }
    }
  });

/** What GEPA does by itself. Nothing at all while it is off. */
export const sweepProposals = (deps: ProposalDeps, now: Date): Effect.Effect<void, ControlPlaneError> =>
  deps.configStore.getConfig().gepa.enabled ? Effect.andThen(collectProposals(deps, now), proposeByItself(deps, now)) : Effect.void;
