/**
 * Factories as the studio sees them: each with the payload fields its runs take, and the layout of
 * its workflow detail page, which an operator can change or reset.
 */
import { Effect } from "effect";
import { inferPayloadFieldsForFactory } from "@tx-agent-kit/factories";
import { optimizerPlugin } from "@tx-agent-kit/optimizer";
import { declaredAgents } from "../arm-agents";
import { fromDomainError, useCase } from "../use-case";
import * as contract from "../catalog/factories";

export const listFactories = useCase({
  ...contract.listFactories,
  deps: ["telRepo"],
  run: (deps) =>
    Effect.gen(function* () {
      const factories = yield* deps.telRepo.listFactories();
      const arms = yield* deps.telRepo.listBanditArms();
      return {
        factories: factories.map(({ agents_json, ...factory }) => ({
          ...factory,
          agents: declaredAgents(agents_json),
          payloadFields: inferPayloadFieldsForFactory({
            outputType: factory.output_type,
            declaredSchemaJson: factory.payload_schema_json ?? null,
            existingArmConfigsJson: arms.filter((arm) => arm.factory_id === factory.id).map((arm) => arm.config_json),
          }),
        })),
        rubrics: (yield* deps.telRepo.listRubrics()).filter(({ id }) => !optimizerPlugin.rubrics.some((rubric) => rubric.id === id)),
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
  deps: ["workflowViews", "enterpriseRepo"],
  run: (deps, config) =>
    Effect.gen(function* () {
      const { factoryId } = config;
      yield* deps.workflowViews.save(factoryId, config).pipe(Effect.mapError(fromDomainError));
      const saved = yield* deps.workflowViews.get(factoryId).pipe(Effect.mapError(fromDomainError));
      yield* deps.enterpriseRepo.recordAudit({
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
  deps: ["workflowViews"],
  run: (deps, { factoryId }) =>
    deps.workflowViews.reset(factoryId).pipe(
      Effect.mapError(fromDomainError),
      Effect.map((config) => ({ ok: true as const, factoryId, config })),
    ),
});

export const factoryUseCases = [listFactories, getWorkflowView, saveWorkflowView, resetWorkflowView] as const;
