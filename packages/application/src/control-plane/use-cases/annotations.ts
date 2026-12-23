/** What people say about runs, all in one list, and how often the judge agrees with their verdicts. */
import { Effect } from "effect";
import { computeJudgeAlignment } from "@factorify/rubrics";
import { encodeKeysetCursor, readKeysetCursor } from "../db/keyset";
import type { AnnotationVerdict } from "@factorify/sdk/protocol";
import { type ControlPlaneDeps, fromDomainError, useCase } from "../use-case";
import * as contract from "../catalog/annotations";

const MOST_PER_PAGE = 200;

export const listAnnotations = useCase({
  ...contract.listAnnotations,
  deps: ["annotations"],
  run: (deps, { cursor, limit, ...filter }) =>
    Effect.gen(function* () {
      const after = yield* readKeysetCursor(cursor, "Invalid keyset cursor on /v1/annotations");
      const { annotations, hasMore } = yield* deps.annotations.list(filter, { limit: Math.min(limit, MOST_PER_PAGE), after }).pipe(Effect.mapError(fromDomainError));
      const { total, judged } = yield* deps.annotations.summary(filter).pipe(Effect.mapError(fromDomainError));
      const last = annotations.at(-1);
      return {
        annotations,
        total,
        hasMore,
        nextCursor: hasMore && last ? encodeKeysetCursor(last.createdAt, last.id) : null,
        // Of everything that matches, not of this page.
        alignment: computeJudgeAlignment(judged),
      };
    }),
});

/** Tell whoever audits or follows a run that something was said about it. */
export const announceAnnotation = (
  deps: Pick<ControlPlaneDeps, "enterpriseRepo" | "instrumentation" | "bus">,
  said: { readonly runId: string; readonly factoryId: string; readonly verdict: AnnotationVerdict; readonly reviewer: string; readonly tags?: ReadonlyArray<string> | undefined },
) =>
  Effect.gen(function* () {
    const { runId, factoryId, verdict, reviewer, tags = [] } = said;
    yield* deps.enterpriseRepo.recordAudit({ actor: reviewer, action: "annotation.created", resourceType: "run", resourceId: runId, detail: { verdict } });
    yield* deps.instrumentation.emit({ eventType: "annotation_recorded", actor: reviewer, runId, factoryId, payload: { verdict, tagCount: tags.length } });
    deps.bus.emit("annotation.created", { runId, verdict });
  });

export const createAnnotation = useCase({
  ...contract.createAnnotation,
  deps: ["runReviews", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const kept = yield* deps.runReviews.annotate(input).pipe(Effect.mapError(fromDomainError));
      yield* announceAnnotation(deps, input);
      return { ok: true as const, ...kept };
    }),
});

export const annotationUseCases = [listAnnotations, createAnnotation] as const;
