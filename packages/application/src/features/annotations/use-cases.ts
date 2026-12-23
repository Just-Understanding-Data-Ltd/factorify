/** What people say about runs, all in one list, and how often the judge agrees with their verdicts. */
import { Effect } from "effect";
import { annotateRun, findRunRow } from "@domains/factory-runs";
import { computeJudgeAlignment } from "@domains/rubrics";
import { ControlPlaneError, inTransaction } from "@factorify/runtime";
import { encodeKeysetCursor, readKeysetCursor } from "../../platform/db/keyset";
import { announceAnnotation } from "../../workflows/announce-annotation";
import { settleReward } from "../../workflows/settle-reward";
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
  deps: ["db", "auditLog", "instrumentation", "bus"],
  run: (deps, input) =>
    Effect.gen(function* () {
      const at = new Date().toISOString();
      const kept = yield* inTransaction(deps.db.orm, (tx) => {
        const remark = annotateRun(tx, input, at);
        if (remark instanceof ControlPlaneError || input.verdict === "note") return remark;
        const run = findRunRow(tx, input.runId);
        if (run) settleReward(tx, run, { at });
        return remark;
      });
      yield* announceAnnotation(deps, input);
      return { ok: true as const, ...kept };
    }),
});

export const annotationUseCases = [listAnnotations, createAnnotation] as const;
