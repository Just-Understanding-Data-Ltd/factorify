/** What waits for a person to decide, and where they may send it back to. It only reads. */
import { Effect } from "effect";
import { liveEntries, placesToGoBack, type RunEntryRow, withRewindTarget } from "@factorify/factory-runs";
import { sqliteAttempt } from "@factorify/runtime";
import { ControlPlaneError } from "../schemas";
import type { WaitingReview } from "../schemas-diagnosis";
import type { ControlPlaneDeps } from "../use-case";

const attempt = sqliteAttempt((failure) => new ControlPlaneError(failure));

/** Where a review sends its run back to: any of `places`, and `target` when nobody names one. */
export const waysBack = (
  { db }: Pick<ControlPlaneDeps, "db">,
  runId: string,
  review: string,
  entries: ReadonlyArray<RunEntryRow>,
): { readonly places: ReadonlyArray<string>; readonly target: string | undefined } => ({
  places: placesToGoBack(entries),
  target: withRewindTarget(db.orm, { run_id: runId, gate_id: review }, { decision: "rewind", rewindToStage: undefined }).rewindToStage,
});

/** The reviews that wait, the longest first. */
export const waitingReviews = Effect.fnUntraced(function* (deps: Pick<ControlPlaneDeps, "db" | "execRepo" | "workflow">, factoryId: string | undefined) {
  const gates = (yield* deps.workflow.listPendingApprovals()).filter((gate) => factoryId === undefined || gate.factory_id === factoryId);
  const reviews = yield* Effect.forEach(
    gates,
    Effect.fnUntraced(function* ({ id: approvalId, run_id: runId, factory_id, gate_id: review, created_at: since }) {
      const run = yield* deps.execRepo.getRun(runId);
      // A run that went on without its answer takes none any more.
      if (run?.status !== "waiting-human-review") return [];
      const { places: steps, target } = yield* attempt("read where a review sends its run", () => waysBack(deps, runId, review, liveEntries(deps.db.orm, runId)));
      return [
        {
          approvalId,
          review,
          runId,
          title: run.title,
          factoryId: factory_id,
          score: run.rubric_score,
          passMark: run.pass_threshold,
          since,
          steps,
          goesBackTo: target ?? null,
        } satisfies WaitingReview,
      ];
    }),
  );
  return { reviews: reviews.flat() };
});
