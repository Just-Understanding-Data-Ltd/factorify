/** What waits for a person to decide, and where they may send it back to. It only reads. */
import { Effect } from "effect";
import { liveEntries, placesToGoBack, rewindTargetOf, type RunEntryRow } from "@domains/factory-runs";
import { attempt } from "@factorify/runtime";
import type { WaitingReview } from "../../platform/schemas-diagnosis";
import type { ControlPlaneDeps } from "../../platform/use-case";

/** Where a review sends its run back to: any of `places`, and `target` when nobody names one. */
export const waysBack = (
  review: string,
  entries: ReadonlyArray<RunEntryRow>,
): { readonly places: ReadonlyArray<string>; readonly target: string | undefined } => ({
  places: placesToGoBack(entries),
  target: rewindTargetOf(entries, review),
});

/** The reviews that wait, the longest first. */
export const waitingReviews = Effect.fnUntraced(function* (deps: Pick<ControlPlaneDeps, "db" | "dispatch" | "workflow">, factoryId: string | undefined) {
  const gates = (yield* deps.workflow.listPendingApprovals()).filter((gate) => factoryId === undefined || gate.factory_id === factoryId);
  const reviews = yield* Effect.forEach(
    gates,
    Effect.fnUntraced(function* ({ id: approvalId, run_id: runId, factory_id, gate_id: review, created_at: since }) {
      const run = yield* deps.dispatch.getRun(runId);
      // A run that went on without its answer takes none any more.
      if (run?.status !== "waiting-human-review") return [];
      const { places: steps, target } = yield* attempt("read where a review sends its run", () => waysBack(review, liveEntries(deps.db.orm, runId)));
      return [
        {
          approvalId,
          review,
          runId,
          title: run.title,
          factoryId: factory_id,
          score: run.rubric_score,
          passMark: run.pass_threshold,
          blockers: run.blocker_count ?? 0,
          since,
          steps,
          goesBackTo: target ?? null,
        } satisfies WaitingReview,
      ];
    }),
  );
  return { reviews: reviews.flat() };
});
