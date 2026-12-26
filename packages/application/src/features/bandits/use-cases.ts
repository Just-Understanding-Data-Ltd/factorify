/**
 * Bandit arms: the treatments a factory's runs are split across. An operator creates arms, reads
 * how well each does and which to retire, selects an arm, decays old evidence and retires arms, and
 * lets the choice between them keep pace with what is left of their agents' limits.
 */
import { Array as Arr, Effect, Record, type Schema } from "effect";
import {
  armMisfit,
  chooseArm,
  computeBetaCredibleInterval95,
  computeParetoFrontier,
  currentPaces,
  currentPacing,
  judgeArms,
  measureArms,
  settingNames,
  stampArmConfig,
  strayNames,
  toBanditState,
} from "@domains/bandit-arms";
import { pacingOf } from "@factorify/config";
import { compareArmScores, declaredAgents, declaredSchemas } from "@domains/factory-runs";
import { announceArmStatus } from "../../workflows/announce-arm-status";
import { checkArmAgents } from "../../workflows/arm-agents";
import { HOW_TO_ENABLE_GEPA, improvedAgents, lastProposalFor, proposalOf, toldNow } from "../../workflows/gepa";
import { attempt, decodeJson, isJsonObject, parseJsonObject } from "@factorify/runtime";
import type { WorkflowSchemas } from "@factorify/sdk/protocol";
import { refuse, useCase } from "../../platform/use-case";
import { quoted } from "../../platform/words";
import * as contract from "./contract";

export const listBandits = useCase({
  ...contract.listBandits,
  deps: ["db", "arms", "factoryDefinitions", "configStore"],
  run: (deps, { factoryId }) =>
    Effect.gen(function* () {
      const rows = yield* deps.arms.list(factoryId);
      const factories = yield* deps.factoryDefinitions.list();
      const states = rows.map((row) => ({ row, state: toBanditState(row) }));
      // Each factory is judged on its own arms, so unrelated factories never compare hit rates.
      const verdicts = Record.map(Arr.groupBy(states, ({ row }) => row.factory_id), (arms) => judgeArms(arms.map(({ state }) => state)));
      const measured = Arr.groupBy(measureArms(deps.db.orm, factoryId), (arm) => arm.factoryId);
      const frontier = new Set(Object.values(measured).flatMap((arms) => computeParetoFrontier(arms).map(({ armId }) => armId)));
      const arms = states.map(({ row, state }) => {
        const verdict = verdicts[row.factory_id];
        const proposal = proposalOf(row);
        const factory = factories.find(({ id }) => id === row.factory_id);
        const parent = rows.find(({ id }) => id === row.parent_arm_id);
        return {
          ...row,
          role: state.role,
          ci95: computeBetaCredibleInterval95(state.alpha, state.beta),
          isLeader: verdict?.leaderArmId === row.id,
          recommendedRetire: verdict?.retireArmIds.includes(row.id) ?? false,
          onFrontier: frontier.has(row.id),
          proposal: proposal && { ...proposal, now: toldNow(factory, parent, proposal.agent) },
        };
      });
      const { enabled } = deps.configStore.getConfig().gepa;
      const improved = factories
        .filter(({ id }) => factoryId === undefined || id === factoryId)
        .flatMap((factory) => {
          const agents = improvedAgents(factory);
          return agents.length > 0 ? [{ factoryId: factory.id, agents, proposal: lastProposalFor(deps, factory.id) }] : [];
        });
      return { arms, gepa: { enabled, howToEnable: enabled ? null : HOW_TO_ENABLE_GEPA, factories: improved } };
    }),
});

/** What the arms made of the same items, whether or not a person has decided about it. */
export const compareBandits = useCase({
  ...contract.compareBandits,
  deps: ["db"],
  run: ({ db }, { factoryId }) => compareArmScores(db.orm, factoryId).pipe(Effect.map((comparisons) => ({ comparisons }))),
});

/**
 * Why an arm that a person writes is not saved. The runs of one that does not fit would fail, and a name that neither the
 * workflow nor another arm of the factory has is a slip, which most likely nothing reads.
 */
const armRefusal = (factoryId: string, schemas: WorkflowSchemas, config: Schema.JsonObject, others: ReadonlyArray<Schema.JsonObject>): string | undefined => {
  const why = armMisfit(schemas, config);
  if (why !== undefined) return `The arm does not fit the settings of "${factoryId}": ${why}`;
  const stray = strayNames(schemas, config).filter((name) => !others.some((other) => name in other));
  if (stray.length === 0) return undefined;
  return `${quoted(stray)} ${stray.length === 1 ? "is no setting" : "are no settings"} of "${factoryId}". It has: ${settingNames(schemas).join(", ") || "none"}`;
};

export const createBanditArm = useCase({
  ...contract.createBanditArm,
  deps: ["arms", "factoryDefinitions", "auditLog", "instrumentation", "bus", "providerCredentials"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const slug = input.slug.trim();
      const factoryId = input.factoryId.trim();
      if (!slug || !factoryId) return yield* refuse("bad_request", "factoryId and slug are required");
      const config = yield* Effect.fromOption(decodeJson(input.configJson.trim() || "{}")).pipe(
        Effect.mapError(() => refuse("bad_request", "configJson must be valid JSON object")),
      );
      if (!isJsonObject(config)) return yield* refuse("bad_request", "configJson must be a JSON object");
      const factory = yield* deps.factoryDefinitions.find(factoryId);
      // A factory without a workflow has yet to say which agents it has.
      if (factory && factory.workflow_name !== null) {
        const providers = yield* deps.providerCredentials.listProviders();
        yield* checkArmAgents(declaredAgents(factory.agents_json), config, providers).pipe(Effect.mapError((why) => refuse("bad_request", why)));
        const others = (yield* deps.arms.list(factoryId)).map(({ config_json }) => parseJsonObject(config_json));
        const refusal = armRefusal(factoryId, declaredSchemas(factory.payload_schema_json), config, others);
        if (refusal !== undefined) return yield* refuse("bad_request", refusal);
      }
      const { configJson, configHash } = stampArmConfig(config, { role: input.role ?? "explore", createdBy: "operator" });
      const arm = yield* deps.arms.create({
        factoryId,
        slug,
        status: input.status ?? "active",
        ...(input.parentArmId ? { parentArmId: input.parentArmId } : {}),
        optimizer: input.optimizer ?? "operator-typed-payload",
        configJson,
      });
      yield* deps.auditLog.record({
        actor: "operator",
        action: "bandit.arm_created",
        resourceType: "bandit_arm",
        resourceId: arm.id,
        detail: { factoryId, slug, status: arm.status, configHash },
      });
      yield* deps.instrumentation.emit({
        eventType: "bandit_arm_created",
        actor: "operator",
        factoryId,
        payload: { armId: arm.id, slug, status: arm.status, configHash },
      });
      deps.bus.emit("bandit.updated", { factoryId, armId: arm.id, slug, action: "created" });
      return { ok: true as const, arm, configHash };
    }),
});

/** The arm that a run of this factory would get now, chosen as that of any run that names none. */
export const selectBanditArm = useCase({
  ...contract.selectBanditArm,
  deps: ["db", "configStore", "instrumentation"],
  run: (deps, { factoryId, ...options }) =>
    Effect.gen(function* () {
      const { orm } = deps.db;
      const chosen = yield* attempt("all", () => chooseArm(orm, factoryId, currentPacing(orm, pacingOf(deps.configStore.getConfig())), options));
      if (!chosen) {
        return yield* refuse("not_found", `No active bandit arms found for factory "${factoryId}"`);
      }
      const { arm, reason, draw, pacing } = chosen;
      yield* deps.instrumentation.emit({
        eventType: "bandit_arm_selected",
        actor: "operator",
        factoryId,
        payload: {
          armId: arm.id,
          slug: arm.slug,
          reason,
          draw,
          ...(pacing ? { multiplier: pacing.multiplier, insteadOf: pacing.insteadOf ?? null } : {}),
        },
      });
      return { ok: true as const, selected: { arm, reason, draw, ...(pacing ? { pacing } : {}) } };
    }),
});

export const decayBandits = useCase({
  ...contract.decayBandits,
  deps: ["arms", "auditLog", "instrumentation"],
  run: (deps, { factoryId, decayFactor }) =>
    Effect.gen(function* () {
      const scope = factoryId ? { factoryId } : {};
      const out = yield* deps.arms.decay({ ...scope, decayFactor });
      yield* deps.auditLog.record({
        actor: "operator",
        action: "bandit.drift_decayed",
        resourceType: "bandit",
        resourceId: factoryId ?? "all",
        detail: out,
      });
      yield* deps.instrumentation.emit({
        eventType: "bandit_drift_decayed",
        actor: "operator",
        ...scope,
        payload: { updatedArms: out.updatedArms, decayFactor: out.decayFactor },
      });
      return { ok: true as const, ...out };
    }),
});

export const setBanditArmStatus = useCase({
  ...contract.setBanditArmStatus,
  deps: ["arms", "auditLog", "instrumentation"],
  run: (deps, { armId, status }) =>
    Effect.gen(function* () {
      if (!(yield* deps.arms.setStatus(armId, status))) {
        return yield* refuse("not_found", `Bandit arm "${armId}" not found`);
      }
      yield* announceArmStatus(deps, { armId, status });
      return { ok: true as const, armId, status };
    }),
});

export const getPacing = useCase({
  ...contract.getPacing,
  deps: ["db", "configStore"],
  run: ({ db: { orm }, configStore }) =>
    attempt("all", () => {
      const settings = pacingOf(configStore.getConfig());
      return { enabled: settings.enabled, reserveFloorPct: settings.reserveFloorPct, providers: currentPaces(orm, settings) };
    }),
});

export const setPacing = useCase({
  ...contract.setPacing,
  deps: ["configStore", "auditLog", "bus"],
  run: (deps, { enabled, reserveFloorPct }) =>
    Effect.gen(function* () {
      yield* deps.configStore.setProviderPacing(enabled, reserveFloorPct);
      const current = deps.configStore.getConfig().providerPacing;
      yield* deps.auditLog.record({
        actor: "operator",
        action: "config.updated",
        resourceType: "config",
        resourceId: "provider_pacing",
        detail: { enabled: current.enabled, reserveFloorPct: current.reserveFloorPct },
      });
      deps.bus.emit("bandit.updated", { pacing: current.enabled });
      return { ok: true as const, enabled: current.enabled, reserveFloorPct: current.reserveFloorPct };
    }),
});

export const banditUseCases = [
  listBandits,
  compareBandits,
  createBanditArm,
  selectBanditArm,
  decayBandits,
  setBanditArmStatus,
  getPacing,
  setPacing,
] as const;
