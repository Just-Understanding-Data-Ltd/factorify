/**
 * Factories as the workbench shows them, each with the settings a new arm can have, and one as a document for whoever
 * works with it. An operator can change or reset the layout of its workflow detail page, the settings of its review
 * page and who approves its work, and stop it or start it again.
 */
import { Effect, Struct } from "effect";
import { declaredAgents } from "@domains/bandit-arms";
import { approvalOf, type ApprovalRule, chooseApproval, FactorySchema, inputFieldsOf, openStop, payloadFieldsOf, stopOf, stoppedFactories } from "@domains/factories";
import { declaredSchemas } from "@domains/factory-runs";
import { optimizerPlugin, PROPOSAL_FACTORY_ID } from "@factorify/optimizer";
import { attempt } from "@factorify/runtime";
import { startFactoryFor, stopFactoryFor } from "../../workflows/factory-stops";
import { countWaiting, letWaitingRunsGo } from "../../workflows/review-rule";
import type { ReviewSettings } from "@factorify/sdk/protocol";
import { type ControlPlaneDeps, refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";
import { factoryDocument } from "./factory-document";

export const listFactories = useCase({
  ...contract.listFactories,
  deps: ["db", "factoryDefinitions", "arms", "rubrics"],
  run: (deps) =>
    Effect.gen(function* () {
      const factories = yield* deps.factoryDefinitions.list();
      const arms = yield* deps.arms.list();
      const stops = yield* attempt("all", () => stoppedFactories(deps.db.orm));
      return {
        factories: factories.map((factory) => {
          const schemas = declaredSchemas(factory.payload_schema_json);
          const stop = stops.get(factory.id);
          return {
            ...Struct.pick(factory, Struct.keys(FactorySchema.fields)),
            approval: approvalOf(factory),
            stopped: stop ? stopOf(stop) : null,
            agents: declaredAgents(factory.agents_json),
            payloadFields: payloadFieldsOf(schemas, arms.filter((arm) => arm.factory_id === factory.id).map((arm) => arm.config_json)),
            inputFields: inputFieldsOf(schemas),
          };
        }),
        rubrics: (yield* deps.rubrics.list()).filter(({ id }) => !optimizerPlugin.rubrics.some((rubric) => rubric.id === id)),
      };
    }),
});

/** A factory that people work with: not the one of proposals, which is Factorify's own. */
const findFactory = (deps: Pick<ControlPlaneDeps, "factoryDefinitions">, factoryId: string) =>
  deps.factoryDefinitions
    .find(factoryId)
    .pipe(Effect.flatMap((factory) => (factory && factoryId !== PROPOSAL_FACTORY_ID ? Effect.succeed(factory) : refuse("not_found", `There is no factory "${factoryId}"`))));

export const getFactory = useCase({
  ...contract.getFactory,
  deps: ["db", "factoryDefinitions", "rubrics", "arms", "reviewSettings"],
  run: (deps, { factoryId }) =>
    Effect.gen(function* () {
      const factory = yield* findFactory(deps, factoryId);
      const stop = yield* attempt("get", () => openStop(deps.db.orm, factoryId));
      return factoryDocument(factory, {
        rubric: (yield* deps.rubrics.list()).find(({ id }) => id === factory.default_rubric_id),
        arms: yield* deps.arms.list(factoryId),
        review: yield* deps.reviewSettings.get(factoryId),
        stopped: stop ? stopOf(stop) : null,
      });
    }),
});

export const getWorkflowView = useCase({
  ...contract.getWorkflowView,
  deps: ["workflowViews"],
  run: (deps, { factoryId }) => deps.workflowViews.get(factoryId).pipe(Effect.map((config) => ({ factoryId, config }))),
});

export const saveWorkflowView = useCase({
  ...contract.saveWorkflowView,
  deps: ["workflowViews", "auditLog"],
  run: (deps, config) =>
    Effect.gen(function* () {
      const { factoryId } = config;
      yield* deps.workflowViews.save(factoryId, config);
      const saved = yield* deps.workflowViews.get(factoryId);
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
      const config = yield* deps.workflowViews.reset(factoryId);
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

/** Keep who a person wants to approve a factory's work, or go back to what its code says. */
const changeApproval = (
  deps: Pick<ControlPlaneDeps, "db" | "factoryDefinitions" | "auditLog" | "instrumentation" | "bus">,
  factoryId: string,
  rule: ApprovalRule | undefined,
) =>
  Effect.gen(function* () {
    yield* findFactory(deps, factoryId);
    yield* attempt("run", () => chooseApproval(deps.db.orm, factoryId, rule));
    const approval = approvalOf(yield* findFactory(deps, factoryId));
    const change = rule ? "updated" : "reset";
    const detail = { change, mode: approval.mode, minScore: approval.minScore };
    yield* deps.auditLog.record({ actor: "operator", action: `approval-rule.${change}`, resourceType: "factory", resourceId: factoryId, detail });
    yield* deps.instrumentation.emit({ eventType: "approval_rule_updated", actor: "operator", factoryId, payload: detail });
    deps.bus.emit("approval-rule.updated", { factoryId });
    return { ok: true as const, factoryId, approval, waiting: yield* countWaiting(deps, factoryId) };
  });

export const setApproval = useCase({
  ...contract.setApproval,
  deps: ["db", "factoryDefinitions", "auditLog", "instrumentation", "bus"],
  run: (deps, { factoryId, mode, minScore = null }) =>
    minScore !== null && mode !== "auto_approve"
      ? refuse("bad_request", `A minScore is the score from which work passes by itself, so it goes with "auto_approve" and not with "${mode}"`)
      : changeApproval(deps, factoryId, { mode, minScore }),
});

export const resetApproval = useCase({
  ...contract.resetApproval,
  deps: ["db", "factoryDefinitions", "auditLog", "instrumentation", "bus"],
  run: (deps, { factoryId }) => changeApproval(deps, factoryId, undefined),
});

export const applyApproval = useCase({
  ...contract.applyApproval,
  deps: ["db", "factoryDefinitions", "auditLog", "instrumentation"],
  run: (deps, { factoryId }) =>
    Effect.gen(function* () {
      yield* findFactory(deps, factoryId);
      const { wentOn, waiting } = yield* letWaitingRunsGo(deps, factoryId);
      yield* deps.auditLog.record({ actor: "operator", action: "approval-rule.applied", resourceType: "factory", resourceId: factoryId, detail: { wentOn, waiting } });
      return { ok: true as const, factoryId, wentOn, waiting };
    }),
});

export const stopFactory = useCase({
  ...contract.stopFactory,
  deps: ["db", "factoryDefinitions", "auditLog", "instrumentation", "bus"],
  run: (deps, { factoryId, reason = "" }) =>
    Effect.gen(function* () {
      yield* findFactory(deps, factoryId);
      return { ok: true as const, factoryId, stopped: yield* stopFactoryFor(deps, { factoryId, reason: reason.trim(), by: "operator" }) };
    }),
});

export const startFactory = useCase({
  ...contract.startFactory,
  deps: ["db", "factoryDefinitions", "auditLog", "instrumentation", "bus"],
  run: (deps, { factoryId }) =>
    Effect.gen(function* () {
      yield* findFactory(deps, factoryId);
      yield* startFactoryFor(deps, { factoryId, by: "operator" });
      return { ok: true as const, factoryId };
    }),
});

export const factoryUseCases = [
  listFactories,
  getFactory,
  getWorkflowView,
  saveWorkflowView,
  resetWorkflowView,
  getReviewSettings,
  saveReviewSettings,
  resetReviewSettings,
  setApproval,
  resetApproval,
  applyApproval,
  stopFactory,
  startFactory,
] as const;

