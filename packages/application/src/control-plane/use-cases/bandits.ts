/**
 * Bandit arms: the treatments a factory's runs are split across. An operator creates arms, reads
 * each arm's credible interval with the kill-and-spawn verdict, selects an arm (paced by provider
 * quota when pacing is on), decays old evidence, retires arms and seeds GEPA candidates.
 */
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  computeBetaCredibleInterval95,
  computeFunnelAttribution,
  evaluateKillAndSpawn,
  formatStageAttributionForGepa,
  FUNNEL_TEMPLATES,
  selectArmWithProviderPacing,
  selectOuterLoopArm,
  toBanditState,
  type TwoLevelArmState,
} from "@tx-agent-kit/bandit-arms";
import { checkArmAgents, declaredAgents } from "../arm-agents";
import { ControlPlaneError } from "../schemas";
import { fromDomainError, useCase } from "../use-case";
import * as contract from "../catalog/bandits";
import { fromQuotaError, toQuotaSnapshot } from "./quotas";

/** Posts an arm must have before kill-and-spawn may retire it. */
const FREEZE_WINDOW_POSTS = 20;

const badRequest = (message: string) => new ControlPlaneError({ code: "bad_request", message });

const isJsonObject = Schema.is(Schema.JsonObject);

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

export const listBandits = useCase({
  ...contract.listBandits,
  deps: ["telRepo", "runMetrics", "configStore"],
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
      const arms = states.map(({ row, state }) => {
        const verdict = verdicts.get(row.factory_id);
        return {
          ...row,
          role: state.role,
          ci95: computeBetaCredibleInterval95(state.alpha, state.beta),
          freezeWindowPosts: FREEZE_WINDOW_POSTS,
          isLeader: verdict?.leaderArmId === row.id,
          recommendedRetire: verdict?.retireArmIds.includes(row.id) ?? false,
        };
      });
      const killAndSpawn = factoryId
        ? (verdicts.get(factoryId) ?? evaluateKillAndSpawn({ arms: [], freezeWindowPosts: FREEZE_WINDOW_POSTS }))
        : Object.fromEntries(verdicts);
      const metrics = factoryId
        ? yield* deps.runMetrics.listForFactory(factoryId).pipe(Effect.mapError(fromDomainError))
        : [];
      return { arms, killAndSpawn, metrics, optimizerConfig: deps.configStore.getConfig().optimizer };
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
      if (!slug || !factoryId) return yield* badRequest("factoryId and slug are required");
      const config = yield* decodeJson(input.configJson.trim() || "{}").pipe(
        Effect.mapError(() => badRequest("configJson must be valid JSON object")),
      );
      if (!isJsonObject(config)) return yield* badRequest("configJson must be a JSON object");
      const factory = yield* deps.telRepo.getFactory(factoryId);
      // A factory of stages has no agents, and reads its arms in its own way.
      if (factory && factory.workflow_name !== null) {
        const providers = yield* deps.providerCredentials.listProviders().pipe(Effect.mapError(fromDomainError));
        yield* checkArmAgents(declaredAgents(factory.agents_json), config, providers).pipe(Effect.mapError(badRequest));
      }
      const canonical = Object.fromEntries(Object.entries(config).sort(([a], [b]) => a.localeCompare(b)));
      const configHash = createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
      const arm = yield* deps.telRepo.createBanditArm({
        factoryId,
        slug,
        status: input.status ?? "active",
        ...(input.parentArmId ? { parentArmId: input.parentArmId } : {}),
        optimizer: input.optimizer ?? "operator-typed-payload",
        configJson: JSON.stringify({ ...canonical, role: input.role ?? "explore", configHash, createdBy: "operator" }),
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
        const quotas = (yield* deps.providerQuotas.list().pipe(Effect.mapError(fromQuotaError))).map(toQuotaSnapshot);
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

export const setBanditArmStatus = useCase({
  ...contract.setBanditArmStatus,
  deps: ["telRepo", "enterpriseRepo", "instrumentation"],
  run: (deps, { armId, status }) =>
    Effect.gen(function* () {
      const updated = yield* deps.telRepo.updateBanditArmStatus(armId, status);
      if (updated.changes === 0) {
        return yield* new ControlPlaneError({ code: "not_found", message: `Bandit arm "${armId}" not found` });
      }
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
      return { ok: true as const, armId, status };
    }),
});

export const triggerGepa = useCase({
  ...contract.triggerGepa,
  deps: ["telRepo", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const created = yield* deps.telRepo.createCandidateArm({
        factoryId: input.factoryId,
        slug: input.slug,
        ...(input.parentArmId ? { parentArmId: input.parentArmId } : {}),
        optimizer: "gepa-manual",
        configJson: JSON.stringify({ mutationSummary: input.mutationSummary, triggeredAt: new Date().toISOString() }),
      });
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "gepa.triggered",
        resourceType: "gepa",
        resourceId: created.id,
        detail: { factoryId: input.factoryId, slug: input.slug },
      });
      yield* deps.instrumentation.emit({
        eventType: "gepa_candidate_created",
        actor: "operator",
        factoryId: input.factoryId,
        payload: { armId: created.id, slug: input.slug },
      });
      deps.bus.emit("gepa.candidate_created", { factoryId: input.factoryId, armId: created.id });
      return { ok: true as const, ...created };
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
  triggerGepa,
] as const;
