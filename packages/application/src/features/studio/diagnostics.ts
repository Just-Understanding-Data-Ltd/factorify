/**
 * Where the work of each factory goes and where it fails: what `analytics.throughput` says of its runs, and beside it
 * the time on the GPU, what a passed run cost, and how each component did. The runs are counted by throughput alone, so
 * no run is in two numbers here that it is not in there.
 */
import { Effect } from "effect";
import type { ComponentsOverTime, WorkDone } from "@domains/factory-runs";
import type { ControlPlaneDeps } from "../../platform/use-case";
import type * as contract from "./contract";
import { periodsOf, throughputIn } from "./throughput";

type Deps = Pick<ControlPlaneDeps, "runThroughput" | "runComponents">;

const NOTHING_DONE: WorkDone = { gpuMs: null, spentMillicents: 0, components: [] };

/** What is known of the work besides its runs, with what one run that passed cost. */
const besideRuns = ({ gpuMs, spentMillicents, components }: WorkDone, passed: number) => ({
  gpuMs,
  spentMillicents,
  costPerPassedMillicents: passed > 0 ? spentMillicents / passed : null,
  components,
});

export const readDiagnostics = (deps: Deps, asked: typeof contract.getDiagnostics.input.Type) =>
  Effect.gen(function* () {
    const periods = yield* periodsOf(asked);
    const { whose, now, steps, until, compared: comparedDays } = periods;
    const between = (from: number | undefined, to: number) => deps.runComponents.between({ from: from ?? to, until: to, now, ...whose });
    const inRange = yield* between(steps[0]?.start, until);
    yield* Effect.yieldNow;
    const compared = comparedDays === null ? null : yield* between(comparedDays.steps[0]?.start, comparedDays.until);
    yield* Effect.yieldNow;
    const flow = yield* throughputIn(deps, periods, [...inRange.factories, ...(compared?.factories ?? [])].map(({ factoryId }) => factoryId));

    const ofFactory = (work: ComponentsOverTime, id: string): WorkDone => work.factories.find((each) => each.factoryId === id) ?? NOTHING_DONE;
    return {
      ...flow,
      all: {
        ...flow.all,
        range: { ...flow.all.range, ...besideRuns(inRange.all, flow.all.range.passed) },
        compared: flow.all.compared === null || compared === null ? null : { ...flow.all.compared, ...besideRuns(compared.all, flow.all.compared.passed) },
      },
      factories: flow.factories.map((factory) => ({
        ...factory,
        range: { ...factory.range, ...besideRuns(ofFactory(inRange, factory.factoryId), factory.range.passed) },
        compared: factory.compared === null || compared === null ? null : { ...factory.compared, ...besideRuns(ofFactory(compared, factory.factoryId), factory.compared.passed) },
      })),
    };
  });
