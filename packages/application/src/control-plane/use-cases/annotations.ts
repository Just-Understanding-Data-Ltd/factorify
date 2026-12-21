/**
 * Human annotations: reviewers' verdicts on runs, how often the AI judge agrees with them, and the
 * per-factory layout of the annotation screen.
 */
import { Effect } from "effect";
import { computeJudgeAlignment } from "@tx-agent-kit/rubrics";
import { fromDomainError, useCase } from "../use-case";
import * as contract from "../catalog/annotations";

export const listAnnotations = useCase({
  ...contract.listAnnotations,
  deps: ["telRepo"],
  run: (deps, { factoryId }) =>
    deps.telRepo.listAnnotations(factoryId).pipe(
      Effect.map((annotations) => ({
        annotations,
        alignment: computeJudgeAlignment(
          annotations
            .filter((a) => a.ai_passed !== null)
            .map((a) => ({ runId: a.run_id, aiPass: a.ai_passed === 1, humanPass: a.verdict === "good" })),
        ),
      })),
    ),
});

export const createAnnotation = useCase({
  ...contract.createAnnotation,
  deps: ["telRepo", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const out = yield* deps.telRepo.recordAnnotation(input);
      yield* deps.enterpriseRepo.recordAudit({
        actor: input.reviewer,
        action: "annotation.created",
        resourceType: "run",
        resourceId: input.runId,
        detail: { verdict: input.verdict },
      });
      yield* deps.instrumentation.emit({
        eventType: "annotation_recorded",
        actor: input.reviewer,
        runId: input.runId,
        factoryId: input.factoryId,
        payload: { verdict: input.verdict, aiPassed: input.aiPassed ?? null, tagCount: input.tags?.length ?? 0 },
      });
      deps.bus.emit("annotation.created", { runId: input.runId, verdict: input.verdict });
      return { ok: true as const, ...out };
    }),
});

export const getAnnotationView = useCase({
  ...contract.getAnnotationView,
  deps: ["annotationViews"],
  run: (deps, { factoryId }) =>
    deps.annotationViews.get(factoryId).pipe(
      Effect.mapError(fromDomainError),
      Effect.map((config) => ({ config })),
    ),
});

export const saveAnnotationView = useCase({
  ...contract.saveAnnotationView,
  deps: ["annotationViews", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, config) =>
    Effect.gen(function* () {
      const { factoryId } = config;
      yield* deps.annotationViews.save(factoryId, config).pipe(Effect.mapError(fromDomainError));
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "annotation-view.updated",
        resourceType: "annotation_view",
        resourceId: factoryId,
        detail: { presetName: config.presetName },
      });
      yield* deps.instrumentation.emit({
        eventType: "annotation_view_updated",
        actor: "operator",
        factoryId,
        payload: { presetName: config.presetName, autoPlay: config.autoPlay },
      });
      deps.bus.emit("annotation-view.updated", { factoryId, presetName: config.presetName });
      return { ok: true as const, config };
    }),
});

export const resetAnnotationView = useCase({
  ...contract.resetAnnotationView,
  deps: ["annotationViews", "bus"],
  run: (deps, { factoryId }) =>
    deps.annotationViews.reset(factoryId).pipe(
      Effect.mapError(fromDomainError),
      Effect.map((config) => {
        deps.bus.emit("annotation-view.reset", { factoryId });
        return { ok: true as const, config };
      }),
    ),
});

export const annotationUseCases = [
  listAnnotations,
  createAnnotation,
  getAnnotationView,
  saveAnnotationView,
  resetAnnotationView,
] as const;
