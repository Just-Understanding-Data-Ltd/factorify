/**
 * Factories as the workbench shows them: each with the settings a new arm can have, the layout of its
 * workflow detail page and the settings of its review page. An operator can change or reset both.
 */
import { Effect } from "effect";
import { inferPayloadFields } from "@domains/factories";
import { optimizerPlugin, PROPOSAL_FACTORY_ID } from "@factorify/optimizer";
import { declaredAgents } from "../arm-agents";
import type { ReviewSettings } from "@factorify/sdk/protocol";
import { type ControlPlaneDeps, fromDomainError, useCase } from "../use-case";
import * as contract from "../catalog/factories";

export const listFactories = useCase({
  ...contract.listFactories,
  deps: ["factoryDefinitions", "arms", "rubrics"],
  run: (deps) =>
    Effect.gen(function* () {
      const factories = yield* deps.factoryDefinitions.list(PROPOSAL_FACTORY_ID);
      const arms = yield* deps.arms.list();
      return {
        factories: factories.map(({ agents_json, payload_schema_json: _unread, ...factory }) => ({
          ...factory,
          agents: declaredAgents(agents_json),
          payloadFields: inferPayloadFields(arms.filter((arm) => arm.factory_id === factory.id).map((arm) => arm.config_json)),
        })),
        rubrics: (yield* deps.rubrics.list()).filter(({ id }) => !optimizerPlugin.rubrics.some((rubric) => rubric.id === id)),
      };
    }),
});

export const getWorkflowView = useCase({
  ...contract.getWorkflowView,
  deps: ["workflowViews"],
  run: (deps, { factoryId }) =>
    deps.workflowViews.get(factoryId).pipe(
      Effect.mapError(fromDomainError),
      Effect.map((config) => ({ factoryId, config })),
    ),
});

export const saveWorkflowView = useCase({
  ...contract.saveWorkflowView,
  deps: ["workflowViews", "auditLog"],
  run: (deps, config) =>
    Effect.gen(function* () {
      const { factoryId } = config;
      yield* deps.workflowViews.save(factoryId, config).pipe(Effect.mapError(fromDomainError));
      const saved = yield* deps.workflowViews.get(factoryId).pipe(Effect.mapError(fromDomainError));
      yield* deps.auditLog.record({
        actor: "operator",
        action: "workflow_view.updated",
        resourceType: "factory",
        resourceId: factoryId,
        detail: { defaultTab: saved.defaultTab, visibleTabs: saved.visibleTabs.join(",") },
      });
      return { ok: true as const, factoryId, config: saved };
    }),
});

export const resetWorkflowView = useCase({
  ...contract.resetWorkflowView,
  deps: ["workflowViews", "auditLog"],
  run: (deps, { factoryId }) =>
    Effect.gen(function* () {
      const config = yield* deps.workflowViews.reset(factoryId).pipe(Effect.mapError(fromDomainError));
      yield* deps.auditLog.record({ actor: "operator", action: "workflow_view.reset", resourceType: "factory", resourceId: factoryId });
      return { ok: true as const, factoryId, config };
    }),
});

export const getReviewSettings = useCase({
  ...contract.getReviewSettings,
  deps: ["reviewSettings"],
  run: (deps, { factoryId }) =>
    deps.reviewSettings.get(factoryId).pipe(Effect.map((settings) => ({ factoryId, settings }))),
});

/** Every change of the settings is audited and announced, whether they were edited or put back. */
const reviewSettingsChanged = (
  deps: Pick<ControlPlaneDeps, "auditLog" | "instrumentation" | "bus">,
  change: "updated" | "reset",
  factoryId: string,
  { mode, quickTags, autoPlay, autoAdvance }: ReviewSettings,
) =>
  Effect.gen(function* () {
    const detail = { change, mode, quickTags: quickTags.join(", "), autoPlay, autoAdvance };
    yield* deps.auditLog.record({ actor: "operator", action: `review-settings.${change}`, resourceType: "factory", resourceId: factoryId, detail });
    yield* deps.instrumentation.emit({ eventType: "review_settings_updated", actor: "operator", factoryId, payload: detail });
    deps.bus.emit(`review-settings.${change}`, { factoryId });
  });

export const saveReviewSettings = useCase({
  ...contract.saveReviewSettings,
  deps: ["reviewSettings", "auditLog", "instrumentation", "bus"],
  run: (deps, { factoryId, ...settings }) =>
    Effect.gen(function* () {
      yield* deps.reviewSettings.save(factoryId, settings);
      yield* reviewSettingsChanged(deps, "updated", factoryId, settings);
      return { ok: true as const, factoryId, settings };
    }),
});

export const resetReviewSettings = useCase({
  ...contract.resetReviewSettings,
  deps: ["reviewSettings", "auditLog", "instrumentation", "bus"],
  run: (deps, { factoryId }) =>
    Effect.gen(function* () {
      const settings = yield* deps.reviewSettings.reset(factoryId);
      yield* reviewSettingsChanged(deps, "reset", factoryId, settings);
      return { ok: true as const, factoryId, settings };
    }),
});

export const factoryUseCases = [
  listFactories,
  getWorkflowView,
  saveWorkflowView,
  resetWorkflowView,
  getReviewSettings,
  saveReviewSettings,
  resetReviewSettings,
] as const;

