/** What came of the runs in some days, in all and step by step. */
import { Effect } from "effect";
import { addOutcomes, type RunOutcomes } from "@domains/factory-runs";
import type { ControlPlaneDeps } from "../../platform/use-case";
import type { Step } from "./steps";

type Deps = Pick<ControlPlaneDeps, "runList" | "spendLedger">;

interface Figures extends RunOutcomes {
  readonly spentMillicents: number;
  /** The factories whose runs the judge scored. */
  readonly judged: ReadonlyArray<string>;
}

const addFigures = (parts: ReadonlyArray<Figures>): Figures => ({
  ...addOutcomes(parts),
  spentMillicents: parts.reduce((total, { spentMillicents }) => total + spentMillicents, 0),
  judged: parts.flatMap(({ judged }) => judged),
});

const iso = (at: number): string => new Date(at).toISOString();

/**
 * The figures of one step or a part of it, of every run or of those of one workspace. Nobody else is answered while the
 * database is read, so everybody else has a turn first.
 */
const figuresOf = (deps: Deps, { start, end }: Step, workspaceId: string | undefined) =>
  Effect.gen(function* () {
    yield* Effect.yieldNow;
    const factories = yield* deps.runList.outcomes(iso(start), iso(end), workspaceId);
    return {
      ...addOutcomes(factories),
      spentMillicents:
        workspaceId === undefined ? yield* deps.spendLedger.billedBetween(iso(start), iso(end)) : yield* deps.runList.billedOfWorkspace(workspaceId, iso(start), iso(end)),
      judged: factories.flatMap(({ factoryId, scores }) => (scores === null ? [] : [factoryId])),
    };
  });

/** The figures of each step, and of all of them until an instant, which may be in the middle of one. What is after `now` has yet to come. */
export const countSteps = (
  deps: Deps,
  steps: ReadonlyArray<Step>,
  { now, until, workspaceId }: { readonly now: number; readonly until: number; readonly workspaceId?: string | undefined },
) =>
  Effect.gen(function* () {
    const counted = yield* Effect.forEach(steps, (step) =>
      Effect.map(step.start < now ? figuresOf(deps, step, workspaceId) : Effect.succeed(addFigures([])), (figures) => ({ ...figures, start: iso(step.start), end: step.end })),
    );
    const under = steps.find(({ start, end }) => start < until && until < end);
    const part = under === undefined ? [] : [yield* figuresOf(deps, { start: under.start, end: until }, workspaceId)];
    return { ...addFigures([...counted.filter(({ end }) => end <= until), ...part]), steps: counted, end: iso(steps.at(-1)?.end ?? until) };
  });
