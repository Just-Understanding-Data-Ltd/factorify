/**
 * Bandit arms: the treatments a factory's runs are split across. An operator creates arms, reads
 * each arm's credible interval with the kill-and-spawn verdict, selects an arm (paced by provider
 * quota when pacing is on), decays old evidence, retires arms and asks for a GEPA proposal.
 */
import { Effect } from "effect";
import {
  computeBetaCredibleInterval95,
  computeFunnelAttribution,
  computeParetoFrontier,
  evaluateKillAndSpawn,
  formatStageAttributionForGepa,
  FUNNEL_TEMPLATES,
  measureArms,
  selectArmWithProviderPacing,
  selectOuterLoopArm,
  stampArmConfig,
  toBanditState,
  type TwoLevelArmState,
} from "@factorify/bandit-arms";
import { factoryPassMark } from "@factorify/factory-runs";
import { checkArmAgents, declaredAgents } from "../arm-agents";
import { HOW_TO_ENABLE_GEPA, improvedAgents, lastProposalFor, proposalOf } from "../gepa";
import { decodeJson, isJsonObject } from "@factorify/runtime";
import { ControlPlaneError } from "../schemas";
import { type ControlPlaneDeps, fromDomainError, refuse, useCase } from "../use-case";
import * as contract from "../catalog/bandits";
import { toQuotaSnapshot } from "./quotas";

/** Posts an arm must have before kill-and-spawn may retire it. */
const FREEZE_WINDOW_POSTS = 20;

export const listBandits = useCase({
  ...contract.listBandits,
  deps: ["db", "telRepo", "runMetrics", "configStore"],
  run: (deps, { factoryId }) =>
    Effect.gen(function* () {
      const rows = yield* deps.telRepo.listBanditArms(factoryId);
      const states = rows.map((row) => ({ row, state: toBanditState(row) }));
      // Each factory is judged on its own arms, so unrelated factories never compare hit rates.
      const statesByFactory = new Map<string, Array<TwoLevelArmState>>();
      for (const { row, state } of states) {
        statesByFactory.set(row.factory_id, [...(statesByFactory.get(row.factory_id) ?? []), state]);
      }
      const verdicts = new Map(
        [...statesByFactory].map(([id, arms]) => [id, evaluateKillAndSpawn({ arms, freezeWindowPosts: FREEZE_WINDOW_POSTS })]),
      );
      const frontier = new Set(
        [...statesByFactory.keys()].flatMap((id) => computeParetoFrontier(measureArms(deps.db.orm, id, factoryPassMark(deps.db.orm, id))).map(({ armId }) => armId)),
      );
      const arms = states.map(({ row, state }) => {
        const verdict = verdicts.get(row.factory_id);
        return {
          ...row,
          role: state.role,
          ci95: computeBetaCredibleInterval95(state.alpha, state.beta),
          freezeWindowPosts: FREEZE_WINDOW_POSTS,
          isLeader: verdict?.leaderArmId === row.id,
          recommendedRetire: verdict?.retireArmIds.includes(row.id) ?? false,
          /** No other active arm beats it on quality, agreement with people, cost and time at once. */
          onFrontier: frontier.has(row.id),
          /** What a GEPA candidate changes, and why; null for every other arm. */
          proposal: proposalOf(row),
        };
      });
      const killAndSpawn = factoryId
        ? (verdicts.get(factoryId) ?? evaluateKillAndSpawn({ arms: [], freezeWindowPosts: FREEZE_WINDOW_POSTS }))
        : Object.fromEntries(verdicts);
      const metrics = factoryId
        ? yield* deps.runMetrics.listForFactory(factoryId).pipe(Effect.mapError(fromDomainError))
        : [];
      const { enabled } = deps.configStore.getConfig().gepa;
      const factories = (yield* deps.telRepo.listFactories())
        .filter(({ id }) => factoryId === undefined || id === factoryId)
        .flatMap((factory) => {
          const agents = improvedAgents(factory);
          return agents.length > 0 ? [{ factoryId: factory.id, agents, proposal: lastProposalFor(deps, factory.id) }] : [];
        });
      return { arms, killAndSpawn, metrics, gepa: { enabled, howToEnable: enabled ? null : HOW_TO_ENABLE_GEPA, factories } };
    }),
});

export const listFunnelTemplates = useCase({
  ...contract.listFunnelTemplates,
  deps: [],
  run: () => Effect.succeed({ templates: Object.values(FUNNEL_TEMPLATES) }),
});

export const evaluateFunnel = useCase({
  ...contract.evaluateFunnel,
  deps: [],
  run: (_deps, { funnel, metrics }) =>
    Effect.sync(() => {
      const attribution = computeFunnelAttribution(funnel, metrics);
      return { ok: true as const, attribution, gepaFeedback: formatStageAttributionForGepa(attribution) };
    }),
});

export const createBanditArm = useCase({
  ...contract.createBanditArm,
  deps: ["telRepo", "enterpriseRepo", "instrumentation", "bus", "providerCredentials"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const slug = input.slug.trim();
      const factoryId = input.factoryId.trim();
      if (!slug || !factoryId) return yield* refuse("bad_request", "factoryId and slug are required");
      const config = yield* Effect.fromOption(decodeJson(input.configJson.trim() || "{}")).pipe(
        Effect.mapError(() => refuse("bad_request", "configJson must be valid JSON object")),
      );
      if (!isJsonObject(config)) return yield* refuse("bad_request", "configJson must be a JSON object");
      const factory = yield* deps.telRepo.getFactory(factoryId);
      // A factory without a workflow has yet to say which agents it has.
      if (factory && factory.workflow_name !== null) {
        const providers = yield* deps.providerCredentials.listProviders().pipe(Effect.mapError(fromDomainError));
        yield* checkArmAgents(declaredAgents(factory.agents_json), config, providers).pipe(Effect.mapError((why) => refuse("bad_request", why)));
      }
      const { configJson, configHash } = stampArmConfig(config, { role: input.role ?? "explore", createdBy: "operator" });
      const arm = yield* deps.telRepo.createBanditArm({
        factoryId,
        slug,
        status: input.status ?? "active",
        ...(input.parentArmId ? { parentArmId: input.parentArmId } : {}),
        optimizer: input.optimizer ?? "operator-typed-payload",
        configJson,
      });
      if (!arm) {
        return yield* new ControlPlaneError({ code: "db_error", message: "Failed to persist new bandit arm" });
      }
      yield* deps.enterpriseRepo.recordAudit({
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

/**
 * Pick an arm for a factory. With provider pacing on (the request's `pacingEnabled`, else the live
 * config), Thompson draws are weighted down for arms on providers near their reserve floor;
 * otherwise the outer-loop bandit applies its share floor, then Thompson sampling.
 */
export const selectBanditArm = useCase({
  ...contract.selectBanditArm,
  deps: ["telRepo", "providerQuotas", "configStore", "instrumentation"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const arms = (yield* deps.telRepo.listBanditArms(input.factoryId)).map(toBanditState);
      const pacing = deps.configStore.getConfig().providerPacing;
      const seed = input.seed !== undefined ? { seed: input.seed } : {};
      if (input.pacingEnabled ?? pacing.enabled) {
        const quotas = (yield* deps.providerQuotas.list().pipe(Effect.mapError(fromDomainError))).map(toQuotaSnapshot);
        const paced = selectArmWithProviderPacing({ arms, quotas, config: { ...pacing, enabled: true }, ...seed });
        if (!paced) {
          return yield* new ControlPlaneError({
            code: "not_found",
            message: `No eligible bandit arm for factory "${input.factoryId}" (none active, or every provider is at its reserve floor)`,
          });
        }
        yield* deps.instrumentation.emit({
          eventType: "bandit_arm_selected",
          actor: "operator",
          factoryId: input.factoryId,
          payload: {
            armId: paced.arm.id,
            slug: paced.arm.slug,
            reason: paced.reason,
            draw: paced.effectiveScore,
            pacingMultiplier: paced.pacingMultiplier,
          },
        });
        return { ok: true as const, selected: { ...paced, draw: paced.effectiveScore } };
      }

      const selected = selectOuterLoopArm({
        arms,
        ...(input.minShareFloor !== undefined ? { minShareFloor: input.minShareFloor } : {}),
        ...seed,
      });
      if (!selected) {
        return yield* new ControlPlaneError({
          code: "not_found",
          message: `No active bandit arms found for factory "${input.factoryId}"`,
        });
      }
      yield* deps.instrumentation.emit({
        eventType: "bandit_arm_selected",
        actor: "operator",
        factoryId: input.factoryId,
        payload: { armId: selected.arm.id, slug: selected.arm.slug, reason: selected.reason, draw: selected.draw },
      });
      return { ok: true as const, selected };
    }),
});

export const decayBandits = useCase({
  ...contract.decayBandits,
  deps: ["telRepo", "enterpriseRepo", "instrumentation"],
  run: (deps, { factoryId, decayFactor }) =>
    Effect.gen(function* () {
      const scope = factoryId ? { factoryId } : {};
      const out = yield* deps.telRepo.applyBanditDriftDecay({ ...scope, decayFactor: decayFactor ?? 0.95 });
      yield* deps.enterpriseRepo.recordAudit({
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

/** Record audit and event for a bandit arm status transition. Shared with `proposals.decide`. */
export const recordBanditArmStatusChange = (
  deps: Pick<ControlPlaneDeps, "enterpriseRepo" | "instrumentation">,
  { armId, status }: { readonly armId: string; readonly status: "active" | "candidate" | "retired" },
): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    yield* deps.enterpriseRepo.recordAudit({
      actor: "operator",
      action: "bandit.status_updated",
      resourceType: "bandit",
      resourceId: armId,
      detail: { status },
    });
    yield* deps.instrumentation.emit({
      eventType: "bandit_arm_status_changed",
      actor: "operator",
      payload: { armId, status },
    });
  });

export const setBanditArmStatus = useCase({
  ...contract.setBanditArmStatus,
  deps: ["telRepo", "enterpriseRepo", "instrumentation"],
  run: (deps, { armId, status }) =>
    Effect.gen(function* () {
      const updated = yield* deps.telRepo.updateBanditArmStatus(armId, status);
      if (updated.changes === 0) {
        return yield* new ControlPlaneError({ code: "not_found", message: `Bandit arm "${armId}" not found` });
      }
      yield* recordBanditArmStatusChange(deps, { armId, status });
      return { ok: true as const, armId, status };
    }),
});

export const banditUseCases = [
  listBandits,
  listFunnelTemplates,
  evaluateFunnel,
  createBanditArm,
  selectBanditArm,
  decayBandits,
  setBanditArmStatus,
] as const;
