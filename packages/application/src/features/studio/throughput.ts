/** How much work went through each factory in some days, beside other days and beside what waits now. */
import { Clock, DateTime, Effect, Option } from "effect";
import type { FactoryThroughput, FlowOverTime, Throughput } from "@domains/factory-runs";
import { type CalendarDays, countDays } from "../../platform/calendar";
import { namedWorkspace } from "../../platform/contract";
import { type ControlPlaneDeps, refuse } from "../../platform/use-case";
import type * as contract from "./contract";
import { asFarInto, type Step, stepsOf } from "./steps";

type Deps = Pick<ControlPlaneDeps, "runThroughput">;
type Unit = (typeof contract.getThroughput.output.Type)["by"];
type Waiting = (typeof contract.getThroughput.output.Type)["all"]["now"];

/** Every run that changed in the days is followed through the log, so more days than these hold up everybody else. */
const MOST_DAYS: Readonly<Record<Unit, number>> = { hour: 7, day: 92 };

const NOBODY_WAITS: Waiting = { queued: 0, running: 0, asleep: 0, waitingForPerson: 0, longestQueuedSince: null };

const together = (waiting: ReadonlyArray<Waiting>): Waiting =>
  waiting.reduce(
    (all, each) => ({
      queued: all.queued + each.queued,
      running: all.running + each.running,
      asleep: all.asleep + each.asleep,
      waitingForPerson: all.waitingForPerson + each.waitingForPerson,
      longestQueuedSince: [all.longestQueuedSince, each.longestQueuedSince].flatMap((since) => (since === null ? [] : [since])).sort()[0] ?? null,
    }),
    NOBODY_WAITS,
  );

/** The figures of a factory of which nothing was recorded in a time: nothing counted and nothing measured, in the same steps. */
const nothingIn = (all: FlowOverTime, factoryId: string): FactoryThroughput => {
  const nothing = { started: 0, finished: 0, passed: 0, failed: 0, calledOff: 0, took: null, waited: null };
  const rate = (perHour: number | null) => (perHour === null ? null : 0);
  return {
    factoryId,
    ...nothing,
    finishedPerHour: rate(all.finishedPerHour),
    steps: all.steps.map(({ start, finishedPerHour }) => ({ start, ...nothing, finishedPerHour: rate(finishedPerHour) })),
    workflowSteps: [],
    failures: [],
  };
};

const endOf = (steps: ReadonlyArray<Step>, otherwise: number): string => new Date(steps.at(-1)?.end ?? otherwise).toISOString();

/** The days that were asked about, cut into steps, and how far into them the figures go. */
export const periodsOf = ({ from, to, timeZone, by, compareFrom, compareTo, factoryId, workspaceId }: typeof contract.getThroughput.input.Type) =>
  Effect.gen(function* () {
    const whose = { factoryId, workspaceId: namedWorkspace(workspaceId) };
    const zone = Option.getOrUndefined(DateTime.zoneMakeNamed(timeZone));
    if (zone === undefined) return yield* refuse("bad_request", `No time zone is called "${timeZone}". Give one such as Europe/London.`);
    if ((compareFrom === undefined) !== (compareTo === undefined)) return yield* refuse("bad_request", "Give both compareFrom and compareTo, or neither.");

    const range = { from: from ?? to, to };
    const unit: Unit = by ?? (countDays(range) <= 2 ? "hour" : "day");
    const cut = (days: CalendarDays) => {
      if (days.to < days.from) return refuse("bad_request", "The range ends before it begins.");
      if (countDays(days) > MOST_DAYS[unit]) return refuse("bad_request", `By the ${unit}, ask for at most ${MOST_DAYS[unit]} days.`);
      return Effect.succeed(stepsOf(days, unit, zone, range));
    };

    const now = yield* Clock.currentTimeMillis;
    const steps = yield* cut(range);
    const comparedSteps = compareFrom === undefined || compareTo === undefined ? null : yield* cut({ from: compareFrom, to: compareTo });
    return {
      whose,
      unit,
      now,
      steps,
      until: Math.min(now, steps.at(-1)?.end ?? now),
      compared: comparedSteps === null ? null : { steps: comparedSteps, until: asFarInto(steps, comparedSteps, now) },
    };
  });

/** What went through in the days of `periodsOf`. A factory in `besides` is told of too, though nothing of its runs was recorded. */
export const throughputIn = (deps: Deps, { whose, unit, now, steps, until, compared: comparedDays }: Effect.Success<ReturnType<typeof periodsOf>>, besides: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    // Nobody else is answered while the database is read, so everybody else has a turn between two readings.
    const waiting = yield* deps.runThroughput.waitingNow(whose);
    yield* Effect.yieldNow;
    const inRange = yield* deps.runThroughput.between({ steps, until, now, ...whose });
    yield* Effect.yieldNow;
    const compared = comparedDays === null ? null : yield* deps.runThroughput.between({ ...comparedDays, now, ...whose });

    const ofFactory = ({ all, factories }: Throughput, id: string) => factories.find((each) => each.factoryId === id) ?? nothingIn(all, id);
    const period = <Flow extends FlowOverTime>(flow: Flow, itsSteps: ReadonlyArray<Step>) => ({ ...flow, end: endOf(itsSteps, now) });
    const factoryIds = [...new Set([...[...waiting, ...inRange.factories, ...(compared?.factories ?? [])].map((each) => each.factoryId), ...besides])].sort();
    return {
      by: unit,
      until: new Date(until).toISOString(),
      all: {
        now: together(waiting),
        range: period(inRange.all, steps),
        compared: compared === null || comparedDays === null ? null : period(compared.all, comparedDays.steps),
      },
      factories: factoryIds.map((id) => {
        const { factoryId: _id, ...ownRange } = ofFactory(inRange, id);
        const { factoryId: _same, ...ownCompared } = ofFactory(compared ?? inRange, id);
        return {
          factoryId: id,
          now: waiting.find((each) => each.factoryId === id) ?? NOBODY_WAITS,
          range: period(ownRange, steps),
          compared: compared === null || comparedDays === null ? null : period(ownCompared, comparedDays.steps),
        };
      }),
    };
  });

export const readThroughput = (deps: Deps, asked: typeof contract.getThroughput.input.Type) => Effect.flatMap(periodsOf(asked), (periods) => throughputIn(deps, periods));
