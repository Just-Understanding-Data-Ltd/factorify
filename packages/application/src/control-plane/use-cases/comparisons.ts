/** Two results side by side: putting them there, what a person sees of them, their answer, and what the answers add up to. */
import { Effect } from "effect";
import type { Comparison } from "@factorify/sdk/protocol";
import type { ControlPlaneError } from "../schemas";
import { type ControlPlaneDeps, fromDomainError, refuse, useCase } from "../use-case";
import * as contract from "../catalog/comparisons";
import { announceAnnotation } from "./annotations";

export const openComparison = useCase({
  ...contract.openComparison,
  deps: ["runComparisons"],
  run: (deps, runs) =>
    deps.runComparisons.open(runs).pipe(
      Effect.mapError(fromDomainError),
      Effect.map(({ id, created }) => ({ ok: true as const, comparisonId: id, created })),
    ),
});

/** A comparison with the settings of its factory's review page. */
const readComparison = (deps: Pick<ControlPlaneDeps, "runComparisons" | "reviewSettings">, comparisonId: string): Effect.Effect<Comparison, ControlPlaneError> =>
  Effect.gen(function* () {
    const compared = yield* deps.runComparisons.get(comparisonId);
    if (!compared) return yield* refuse("not_found", `Comparison ${comparisonId} not found`);
    return { ...compared, settings: yield* deps.reviewSettings.get(compared.factoryId) };
  }).pipe(Effect.mapError(fromDomainError));

export const getComparison = useCase({
  ...contract.getComparison,
  deps: ["runComparisons", "reviewSettings"],
  run: (deps, { comparisonId }) => readComparison(deps, comparisonId),
});

export const answerComparison = useCase({
  ...contract.answerComparison,
  deps: ["runComparisons", "reviewSettings", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, { comparisonId, ...answer }) =>
    Effect.gen(function* () {
      const said = yield* deps.runComparisons.answer({ id: comparisonId, ...answer }).pipe(Effect.mapError(fromDomainError));
      yield* Effect.forEach(said, ({ side, ...ofRun }) => announceAnnotation(deps, { ...ofRun, reviewer: answer.reviewer, tags: answer[side]?.tags }));
      return { ok: true as const, comparison: yield* readComparison(deps, comparisonId) };
    }),
});

export const tallyComparisons = useCase({
  ...contract.tallyComparisons,
  deps: ["runComparisons"],
  run: (deps, { factoryId }) =>
    deps.runComparisons.contests(factoryId).pipe(
      Effect.mapError(fromDomainError),
      Effect.map((contests) => ({ contests })),
    ),
});

export const comparisonUseCases = [openComparison, getComparison, answerComparison, tallyComparisons] as const;
