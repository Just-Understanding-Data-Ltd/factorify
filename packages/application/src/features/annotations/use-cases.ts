/** What people say about runs, all in one list, and how often the judge agrees with their verdicts. */
import { Effect } from "effect";
import { computeJudgeAlignment } from "@domains/rubrics";
import { encodeKeysetCursor, readKeysetCursor } from "../../platform/db/keyset";
import { announceAnnotation } from "../../workflows/announce-annotation";
import { useCase } from "../../platform/use-case";
import * as contract from "./contract";

export const listAnnotations = useCase({
  ...contract.listAnnotations,
  deps: ["annotations"],
  run: (deps, { cursor, limit, ...filter }) =>
    Effect.gen(function* () {
      const after = yield* readKeysetCursor(cursor, "Invalid keyset cursor on /v1/annotations");
      const { annotations, hasMore } = yield* deps.annotations.list(filter, { limit, after });
      const { total, judged } = yield* deps.annotations.summary(filter);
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

export const createAnnotation = useCase({
  ...contract.createAnnotation,
  deps: ["runReviews", "auditLog", "instrumentation", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const kept = yield* deps.runReviews.annotate(input);
      yield* announceAnnotation(deps, input);
      return { ok: true as const, ...kept };
    }),
});

export const annotationUseCases = [listAnnotations, createAnnotation] as const;
