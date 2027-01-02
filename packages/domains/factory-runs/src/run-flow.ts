/**
 * How much work went through a factory in some time, reckoned from what the log says became of each run. A run is
 * followed from one status to the next, so that the time a worker had it, the time it waited and the time a person took
 * are told apart. These are the rules alone: run-throughput.ts reads the log for them.
 */
import { Schema } from "effect";
import { CLOSING_EVENTS, isTerminalRunStatus, type TerminalRunStatus } from "./run-status";

const HOUR_MS = 3_600_000;

/** How long something took over several runs or tries. */
export const SpreadSchema = Schema.Struct({
  /** How many were measured. */
  count: Schema.Finite,
  /** The middle one, or the mean of the two in the middle. */
  medianMs: Schema.Finite,
  /** The slowest tenth took at least this long: nine in ten were no slower. */
  p90Ms: Schema.Finite,
});
export type Spread = typeof SpreadSchema.Type;

export const RunFlowSchema = Schema.Struct({
  /** Runs that a worker took up for the first time, or for the first time since they were reopened after they had ended. One that was tried again after a failure is not started again. */
  started: Schema.Finite,
  /** Times that the work of a run was finished: it was put before a person, or the run passed without one having been asked. Not yet approved by anybody: that is `passed`. */
  finished: Schema.Finite,
  /** `finished` for each hour of the time that has gone by; null for a time that has yet to begin. */
  finishedPerHour: Schema.NullOr(Schema.Finite),
  /** Runs that passed: a person or a rule approved the work, or nothing asked for that. As `analytics.outcomes` counts them: one that was run again counts each time that it ended. */
  passed: Schema.Finite,
  /** Runs that failed, were turned down or ran out of time, as `analytics.outcomes` counts them. */
  failed: Schema.Finite,
  /** Runs that somebody cancelled or terminated, which says nothing of the work. */
  calledOff: Schema.Finite,
  /**
   * How long the runs that passed took, from when each was created, or was last reopened after it had ended, until it
   * passed. The time that it waited for a person is left out. Null when none passed, or nobody wrote down when they began.
   */
  took: Schema.NullOr(SpreadSchema),
  /** How much of `took` no worker had the run: it waited in its queue, for a timer, a signal or a run that it started. */
  waited: Schema.NullOr(SpreadSchema),
});
export type RunFlow = typeof RunFlowSchema.Type;

export const StepTimeSchema = Schema.Struct({
  /** A step of the factory's workflow, by its name. */
  step: Schema.String,
  /** How many tries of it ended. */
  ended: Schema.Finite,
  /** How many of those ended in a failure, whether or not the step was then tried again. */
  failed: Schema.Finite,
  /** How long a try took. Null when no worker said. */
  took: Schema.NullOr(SpreadSchema),
  /** The time of all tries together, which shows where the time of the factory goes. Null as `took` is. */
  totalMs: Schema.NullOr(Schema.Finite),
});
export type StepTime = typeof StepTimeSchema.Type;

export const RunFailuresSchema = Schema.Struct({
  /** The step that the run was at. Null when nobody wrote that down. */
  step: Schema.NullOr(Schema.String),
  /** How the run ended. */
  ending: Schema.Literals(["failed", "rejected", "timed_out"]),
  /** What the worker or the control plane gave as the cause, as a short code. Null when it gave none, and for work that a person turned down. */
  cause: Schema.NullOr(Schema.String),
  count: Schema.Finite,
  /** When it last happened. */
  lastAt: Schema.String,
});
export type RunFailures = typeof RunFailuresSchema.Type;

export const WaitingNowSchema = Schema.Struct({
  /** Runs that wait for a worker, those among them that are not to begin before a certain time too. */
  queued: Schema.Finite,
  /** Runs that a worker has. */
  running: Schema.Finite,
  /** Runs that wait for a timer, a signal or a run that they started. */
  asleep: Schema.Finite,
  /** Runs whose work waits for a person. */
  waitingForPerson: Schema.Finite,
  /** When the queued run that has been left alone the longest last changed. Null when none is queued. */
  longestQueuedSince: Schema.NullOr(Schema.String),
});
export type WaitingNow = typeof WaitingNowSchema.Type;

/** One line of the log about a run: it was created, or it went from one status to another. */
export interface FlowEvent {
  readonly runId: string;
  readonly factoryId: string;
  readonly type: string;
  readonly at: string;
  readonly step: string | null;
  readonly to: string | null;
  readonly from: string | null;
  readonly signature: string | null;
  readonly reason: string | null;
}

/** Something that counts, and when it happened. */
export type FlowFact =
  | { readonly kind: "started" | "finished"; readonly at: number; readonly factoryId: string }
  | {
      readonly kind: "ended";
      readonly at: number;
      readonly factoryId: string;
      readonly ending: TerminalRunStatus;
      readonly step: string | null;
      readonly cause: string | null;
      /** Null when nobody wrote down when the run began. */
      readonly tookMs: number | null;
      readonly waitedMs: number | null;
    };

const endingOf = (type: string): TerminalRunStatus | undefined => Object.entries(CLOSING_EVENTS).flatMap(([status, events]) => (isTerminalRunStatus(status) && events.includes(type) ? [status] : []))[0];

/** What a person wrote when turning work down is no cause that can be counted, and nobody else's to read. */
const causeOf = (ending: TerminalRunStatus, { signature, reason }: FlowEvent): string | null => (ending === "rejected" ? null : (signature ?? reason));

type RunFlowSpan =
  | { readonly _tag: "unbegun" }
  | {
      readonly _tag: "active";
      readonly workedMs: number;
      readonly waitedMs: number;
      readonly started: boolean;
      readonly shown: boolean;
    };

const FRESH_SPAN: RunFlowSpan = { _tag: "active", workedMs: 0, waitedMs: 0, started: false, shown: false };

const advanceSpanTime = (span: RunFlowSpan, status: string | null, spent: number): RunFlowSpan => {
  if (span._tag !== "active") return span;
  if (status === "running") return { ...span, workedMs: span.workedMs + spent };
  if (status !== null && status !== "waiting-human-review") return { ...span, waitedMs: span.waitedMs + spent };
  return span;
};

/** What counts of one run, from the lines of the log about it, in the order they were written. */
export const factsOfRun = (events: ReadonlyArray<FlowEvent>): ReadonlyArray<FlowFact> => {
  const facts: Array<FlowFact> = [];
  const state: { status: string | null; since: number; span: RunFlowSpan } = {
    status: null,
    since: 0,
    span: { _tag: "unbegun" },
  };
  for (const event of events) {
    const at = Date.parse(event.at);
    const { factoryId } = event;
    if (event.type === "run_created") {
      state.span = FRESH_SPAN;
      state.status = "queued";
      state.since = at;
      continue;
    }
    state.span = advanceSpanTime(state.span, state.status, Math.max(0, at - state.since));
    if (event.type === "run_reset" && isTerminalRunStatus(event.from ?? state.status)) {
      state.span = FRESH_SPAN;
    }
    if (event.to === "running" && (state.span._tag !== "active" || !state.span.started)) {
      if (state.span._tag === "active") state.span = { ...state.span, started: true };
      facts.push({ kind: "started", at, factoryId });
    }
    if (event.to === "waiting-human-review") {
      if (state.span._tag === "active") state.span = { ...state.span, shown: true };
      facts.push({ kind: "finished", at, factoryId });
    }
    const ending = endingOf(event.type);
    if (ending !== undefined) {
      const wasShown = state.span._tag === "active" && state.span.shown;
      if (ending === "passed" && !wasShown) facts.push({ kind: "finished", at, factoryId });
      const tookMs = state.span._tag === "active" ? state.span.workedMs + state.span.waitedMs : null;
      const waitedMs = state.span._tag === "active" ? state.span.waitedMs : null;
      facts.push({ kind: "ended", at, factoryId, ending, step: event.step, cause: causeOf(ending, event), tookMs, waitedMs });
      state.span = { _tag: "unbegun" };
    }
    state.status = event.to;
    state.since = at;
  }
  return facts;
};

const NOT_PASSED: ReadonlyArray<string> = ["failed", "rejected", "timed_out"];

/** The middle and the slowest tenth of these times, or null when there are none. */
export const spreadOf = (times: ReadonlyArray<number>): Spread | null => {
  if (times.length === 0) return null;
  const sorted = [...times].sort((a, b) => a - b);
  const at = (index: number) => sorted[index] ?? 0;
  const half = Math.floor(sorted.length / 2);
  return { count: sorted.length, medianMs: sorted.length % 2 === 1 ? at(half) : (at(half - 1) + at(half)) / 2, p90Ms: at(Math.ceil(sorted.length * 0.9) - 1) };
};

const times = (values: ReadonlyArray<number | null>): ReadonlyArray<number> => values.flatMap((value) => (value === null ? [] : [value]));

/** The figures of these facts, which happened in a time of which so much has gone by. */
export const flowOf = (facts: ReadonlyArray<FlowFact>, elapsedMs: number): RunFlow => {
  const ended = facts.flatMap((fact) => (fact.kind === "ended" ? [fact] : []));
  const passed = ended.filter(({ ending }) => ending === "passed");
  const finished = facts.filter(({ kind }) => kind === "finished").length;
  return {
    started: facts.filter(({ kind }) => kind === "started").length,
    finished,
    finishedPerHour: elapsedMs > 0 ? finished / (elapsedMs / HOUR_MS) : null,
    passed: passed.length,
    failed: ended.filter(({ ending }) => NOT_PASSED.includes(ending)).length,
    calledOff: ended.filter(({ ending }) => ending === "cancelled" || ending === "terminated").length,
    took: spreadOf(times(passed.map(({ tookMs }) => tookMs))),
    waited: spreadOf(times(passed.map(({ waitedMs }) => waitedMs))),
  };
};

/** No more kinds of failure than this are told of a factory: the rest are rare ones, and their runs are still in `failed`. */
const MOST_FAILURES = 50;

const isFailure = Schema.is(RunFailuresSchema.fields.ending);

/** The failures among these facts by step and by cause, the most frequent first. */
export const failuresOf = (facts: ReadonlyArray<FlowFact>): ReadonlyArray<RunFailures> => {
  const kinds = new Map<string, RunFailures>();
  for (const fact of facts) {
    if (fact.kind !== "ended" || !isFailure(fact.ending)) continue;
    const key = JSON.stringify([fact.step, fact.ending, fact.cause]);
    const known = kinds.get(key);
    const lastAt = new Date(fact.at).toISOString();
    kinds.set(key, { step: fact.step, ending: fact.ending, cause: fact.cause, count: (known?.count ?? 0) + 1, lastAt: known !== undefined && known.lastAt > lastAt ? known.lastAt : lastAt });
  }
  const name = ({ step, cause }: RunFailures) => `${step ?? ""} ${cause ?? ""}`;
  return [...kinds.values()].sort((a, b) => b.count - a.count || name(a).localeCompare(name(b))).slice(0, MOST_FAILURES);
};

/** A try of a workflow's step that ended. */
export interface StepTry {
  readonly step: string;
  readonly ok: boolean;
  /** Null when the worker did not say. */
  readonly durationMs: number | null;
}

/** How long each step took, the one that took the most time of all first, and those that nobody measured last. */
export const stepTimesOf = (tries: ReadonlyArray<StepTry>): ReadonlyArray<StepTime> =>
  [...new Set(tries.map(({ step }) => step))]
    .map((step) => {
      const ofStep = tries.filter((each) => each.step === step);
      const measured = times(ofStep.map(({ durationMs }) => durationMs));
      return {
        step,
        ended: ofStep.length,
        failed: ofStep.filter(({ ok }) => !ok).length,
        took: spreadOf(measured),
        totalMs: measured.length === 0 ? null : measured.reduce((total, each) => total + each, 0),
      };
    })
    .sort((a, b) => (b.totalMs ?? -1) - (a.totalMs ?? -1) || a.step.localeCompare(b.step));
