/**
 * Step execution helpers extracted from attempt.ts: timeout enforcement, StepContext
 * construction, tool instrumentation, and outcome saving.
 */
import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Latch, Option, Schema } from "effect";
import { describeFailure } from "./failure";
import { type JournalError, type RunJournal, StepError, type StepHost, type StepNotes, type StepReport } from "./journal";
import {
  type Artifact,
  type AskedAgent,
  type EntryError,
  type EntryOutcome,
  isTurnedAway,
  type LeaveRunInput,
  MAX_STEP_PARTS,
  type OpenRun,
  type PublishedRef,
  PublishedRefSchema,
  type StartStepReply,
  type StepPart,
  StepPartSchema,
  type Wait,
} from "./protocol";
import { type NamedStep, StepContext } from "./runtime";
import { choiceOf } from "./settings";
import { outcomeOf } from "./values";

/** How long a step may take that does not say. Long enough for any real one. */
const STEP_TIMEOUT = Duration.hours(24);
/** Grace for paid calls so an in-flight call can settle and report its spend. */
const CALL_GRACE = Duration.minutes(5);
/** 23 days. A timer that is set for longer than 2^31 ms rings at once. */
const LONGEST_CALL_SEC = 2_000_000;
/** What a tool fails with that could not write to the journal. */
export const JOURNAL_UNAVAILABLE = "journal_unavailable";

export type Blocked =
  | { readonly reason: "waiting"; readonly name: string }
  | Exclude<LeaveRunInput["because"], { readonly reason: "waiting" }>
  | { readonly reason: "broken"; readonly error: JournalError };

export type Next = { readonly outcome: EntryOutcome } | { readonly blocked: Blocked } | { readonly until: Effect.Effect<void> };

export interface Unanswered {
  readonly asked: Wait;
  isOpen: boolean;
  readonly told: Deferred.Deferred<EntryOutcome>;
}

export interface StepUnderWay {
  readonly step: string;
  readonly open: Set<Unanswered>;
  asking: number;
  readonly asked: Latch.Latch;
}

export interface Spent {
  runs: number;
  durationMs: number;
  costMillicents: number | undefined;
  providerId: string | undefined;
}

export type Begun = Extract<StartStepReply, { readonly next: "run" }>;

const readRef = Schema.decodeEffect(PublishedRefSchema);
const readPart = Schema.decodeOption(StepPartSchema);
export const InsideStep = Context.Reference<StepUnderWay | undefined>("@factorify/sdk/attempt/InsideStep", {
  defaultValue: () => undefined,
});

const tookTooLong = (timeout: Duration.Input) =>
  new StepError({
    signature: "step_timeout",
    message: `It had not ended after ${Duration.format(Duration.fromInputUnsafe(timeout))}, the most it may take`,
    retryable: true,
  });

/** One that hangs is stopped like one that failed for now, so what it had cost is kept and its places are free. */
const inTime = ({ perform, timeout = STEP_TIMEOUT }: NamedStep, isCalling: () => boolean): NamedStep["perform"] =>
  Effect.sleep(timeout).pipe(
    Effect.andThen(Effect.suspend(() => (isCalling() ? Effect.sleep(CALL_GRACE) : Effect.void))),
    Effect.andThen(tookTooLong(timeout)),
    Effect.raceFirst(perform),
  );

/** How long a call may take: what is left of its step's timeout and `more`, or its own limit when that is shorter. */
const limitOf = (
  step: NamedStep,
  startedAt: number,
  timeoutSec: number | undefined,
  more = Duration.zero,
): Effect.Effect<{ readonly timeoutSec?: number }, StepError> => {
  if (step.timeout === undefined && timeoutSec === undefined) return Effect.succeed({});
  const { timeout = STEP_TIMEOUT } = step;
  return Effect.flatMap(Clock.currentTimeMillis, (now) => {
    const left = Math.ceil((startedAt + Duration.toMillis(Duration.fromInputUnsafe(timeout)) - now) / 1000);
    return left > 0
      ? Effect.succeed({ timeoutSec: Math.min(left + Duration.toSeconds(more), timeoutSec ?? LONGEST_CALL_SEC, LONGEST_CALL_SEC) })
      : tookTooLong(timeout);
  });
};

/** What a step failed with. Its own name is not told, as the entry has that already. */
const failureOf = (name: string, cause: Cause.Cause<Effect.Error<NamedStep["perform"]>>): EntryError => {
  const { step, ...error } = describeFailure(cause);
  const isRetryable = cause.reasons.some((reason) => Cause.isFailReason(reason) && reason.error._tag === "StepError" && reason.error.retryable === true);
  return { ...error, ...(step === undefined || step === name ? {} : { step }), ...(isRetryable ? { retryable: true } : {}) };
};

/** Reject non-finite cost numbers before they reach the journal. */
const guardFiniteCost =
  (runId: string, stepName: string, add: StepReport["addCost"]): StepReport["addCost"] =>
  (cost) =>
    Number.isFinite(cost.millicents)
      ? add(cost)
      : Effect.logWarning(`Step "${stepName}" of run ${runId} says it cost ${cost.millicents}, which is no number. That is not counted`);

export interface PerformStepEnv {
  readonly journal: RunJournal;
  readonly host: StepHost;
  readonly open: OpenRun;
  readonly unanswered: Set<Unanswered>;
  readonly getBroken: () => JournalError | undefined;
  readonly notesOf: (step: string) => StepNotes;
  readonly stayBlocked: (why: Blocked) => Effect.Effect<EntryOutcome>;
  readonly save: (finished: Parameters<RunJournal["finishStep"]>[0]) => Effect.Effect<Next, JournalError>;
}

interface StepTracking {
  sessionId: string | undefined;
  artifact: Artifact | undefined;
  calls: number;
  readonly agents: Array<AskedAgent>;
  readonly refs: Array<PublishedRef>;
  readonly parts: Array<StepPart>;
}

const buildStepContextValue = (input: {
  readonly runId: string;
  readonly attempt: number;
  readonly step: NamedStep;
  readonly first: string;
  readonly open: OpenRun;
  readonly wasBegun: boolean;
  readonly feedback: Begun["feedback"];
  readonly startedAt: number;
  readonly tools: Effect.Success<ReturnType<StepHost["tools"]>>;
  readonly tracking: StepTracking;
}) => {
  const { runId, attempt, step, first, open, wasBegun, feedback, startedAt, tools, tracking } = input;
  const { name } = step;
  const call = <A>(timeoutSec: number | undefined, work: (limit: { readonly timeoutSec?: number }) => Effect.Effect<A, StepError>): Effect.Effect<A, StepError> =>
    Effect.flatMap(limitOf(step, startedAt, timeoutSec), (limit) =>
      Effect.acquireUseRelease(Effect.sync(() => (tracking.calls += 1)), () => work(limit), () => Effect.sync(() => (tracking.calls -= 1))),
    );

  const askAgent: typeof tools.askAgent = (ask) =>
    call(ask.timeoutSec, (limit) => {
      const { standsInFor } = ask;
      const besides = { ...(ask.tools ? { tools: ask.tools.map(({ name: toolName }) => toolName) } : {}), ...(standsInFor ? { standsInFor } : {}) };
      const place = tracking.agents.push({ ...choiceOf(ask), ...besides }) - 1;
      return tools.askAgent({ ...ask, ...limit }).pipe(
        Effect.tap(({ thread }) => Effect.sync(() => { tracking.agents[place] = { ...choiceOf(thread), ...besides }; })),
        Effect.tapError(({ signature: failedWith }) => Effect.sync(() => { tracking.agents[place] = { ...choiceOf(ask), ...besides, failedWith }; })),
      );
    });

  return {
    runId,
    step: name,
    attempt,
    arm: open.arm,
    idempotencyKey: `${runId}/${first}`,
    startedBefore: wasBegun,
    feedback,
    addCost: guardFiniteCost(runId, name, tools.addCost),
    publishRef: (ref: PublishedRef) =>
      readRef(ref).pipe(
        Effect.mapError(({ message }) => new StepError({ signature: "invalid_external_ref", message })),
        Effect.tap((published) => Effect.sync(() => tracking.refs.push(published))),
      ),
    recordPart: (part: StepPart) =>
      Effect.sync(() => {
        const read = readPart(part);
        if (Option.isSome(read) && tracking.parts.length < MAX_STEP_PARTS) tracking.parts.push(read.value);
      }),
    tools: {
      folder: tools.folder,
      ...(tools.isAtReserve ? { isAtReserve: tools.isAtReserve } : {}),
      ...(tools.stopsAtReserve ? { stopsAtReserve: tools.stopsAtReserve } : {}),
      askAgent,
      runCommand: (run: Parameters<typeof tools.runCommand>[0]) =>
        run.spends === undefined
          ? Effect.flatMap(limitOf(step, startedAt, run.timeoutSec, CALL_GRACE), (limit) => tools.runCommand({ ...run, ...limit }))
          : call(run.timeoutSec, (limit) => tools.runCommand({ ...run, ...limit })),
      generateMedia: (request: Parameters<typeof tools.generateMedia>[0], waiting?: Parameters<typeof tools.generateMedia>[1]) =>
        call(waiting?.timeoutSec, (limit) => tools.generateMedia(request, limit)),
      publishFile: (path: string) =>
        Effect.tap(tools.publishFile(path), (published) => Effect.sync(() => { tracking.artifact = published; })),
      ...(tools.pruneFiles ? { pruneFiles: tools.pruneFiles } : {}),
      storeFolder: tools.storeFolder,
    },
  };
};

const settleInterruptedExit = (
  env: PerformStepEnv,
  exit: Exit.Exit<Effect.Success<NamedStep["perform"]>, Effect.Error<NamedStep["perform"]>>,
  underWayHere: StepUnderWay,
  stopWaiting: Effect.Effect<void>,
  tellStopped: Effect.Effect<void>,
): Effect.Effect<Next | undefined> =>
  Effect.gen(function* () {
    if (!Exit.isFailure(exit) || !Cause.hasInterrupts(exit.cause)) return undefined;
    yield* Effect.interruptible(Effect.void).pipe(Effect.onInterrupt(() => Effect.andThen(stopWaiting, tellStopped)));
    if (!Cause.hasInterruptsOnly(exit.cause)) return undefined;
    const broken = env.getBroken();
    if (broken) return yield* Effect.as(stopWaiting, { blocked: { reason: "broken", error: broken } } satisfies Next);
    if (underWayHere.open.size === 0) return undefined;
    const until = Effect.raceAllFirst(
      [...underWayHere.open].map(({ asked, told }) => Effect.raceFirst(env.stayBlocked({ reason: "waiting", name: asked.name }), Deferred.await(told))),
    );
    return { until: Effect.asVoid(Effect.interruptible(until)).pipe(Effect.onInterrupt(() => tellStopped), Effect.ensuring(stopWaiting)) } satisfies Next;
  });

/** Run one step handler inside its scoped StepContext and save or suspend its outcome. */
export const performStep = (
  env: PerformStepEnv,
  step: NamedStep,
  begun: Begun,
  spent: Spent,
): Effect.Effect<Next, JournalError> =>
  Effect.gen(function* () {
    const { journal, host, open, unanswered } = env;
    const { runId, attempt } = journal;
    const { name, kind } = step;
    const first = step.tryOf ?? name;
    const underWayHere: StepUnderWay = { step: first, open: new Set(), asking: 0, asked: Latch.makeUnsafe() };
    const wasBegun = (begun.startedBefore ?? false) || first !== name || spent.runs > 0;
    spent.runs += 1;
    const startedAt = yield* Clock.currentTimeMillis;

    const tracking: StepTracking = { sessionId: undefined, artifact: undefined, calls: 0, agents: [], refs: [], parts: [] };
    const report: StepReport = {
      addCost: guardFiniteCost(runId, name, (cost) =>
        Effect.sync(() => {
          spent.costMillicents = (spent.costMillicents ?? 0) + cost.millicents;
          spent.providerId = cost.providerId ?? spent.providerId;
        }),
      ),
      setSession: (id) => Effect.sync(() => { tracking.sessionId = id; }),
    };

    const feedback = begun.feedback ?? (open.feedback?.step === first ? open.feedback : undefined);
    const exit = yield* host
      .tools({
        name,
        needs: step.needs,
        run: open,
        runSpentMillicents: begun.runSpentMillicents,
        spendLimit: begun.spendLimit,
        unpriced: begun.unpriced,
        feedback,
        report,
        notes: env.notesOf(first),
      })
      .pipe(
        Effect.flatMap((tools) =>
          Effect.provideService(
            inTime(step, () => tracking.calls > 0),
            StepContext,
            buildStepContextValue({ runId, attempt, step, first, open, wasBegun, feedback, startedAt, tools, tracking }),
          ),
        ),
        Effect.scoped,
        Effect.provideService(InsideStep, underWayHere),
        Effect.interruptible,
        Effect.exit,
      );

    spent.durationMs += (yield* Clock.currentTimeMillis) - startedAt;
    const { costMillicents, providerId, durationMs } = spent;
    const hasMore = (costMillicents ?? 0) !== 0 || step.needs.length > 0;
    const tellStopped = hasMore ? Effect.ignore(journal.stopStep({ name, costMillicents: costMillicents ?? 0, providerId, durationMs })) : Effect.void;
    const stopWaiting = Effect.sync(() => {
      for (const each of underWayHere.open) unanswered.delete(each);
    });

    const interrupted = yield* settleInterruptedExit(env, exit, underWayHere, stopWaiting, tellStopped);
    if (interrupted !== undefined) return interrupted;

    yield* stopWaiting;
    const failures = Exit.isFailure(exit)
      ? exit.cause.reasons.flatMap((reason) => (Cause.isFailReason(reason) && reason.error._tag === "StepError" ? [reason.error] : []))
      : [];
    const needs = failures.flatMap((failure) => failure.needs ?? []);
    if (needs.length > 0) return { blocked: { reason: "elsewhere", step: name, needs } } satisfies Next;

    const outcome: EntryOutcome = Exit.isSuccess(exit) ? outcomeOf(exit.value.value) : { ok: false, error: failureOf(name, exit.cause) };
    const verdict = Exit.isSuccess(exit) ? exit.value : undefined;
    return yield* env.save({
      name,
      kind,
      outcome,
      retryable: failures.some(({ retryable, signature }) => retryable === true && (step.isRetried !== true || isTurnedAway(signature) || signature === JOURNAL_UNAVAILABLE)),
      durationMs,
      costMillicents,
      providerId,
      sessionId: tracking.sessionId,
      ...(tracking.agents.length > 0 ? { agents: tracking.agents } : {}),
      artifact: tracking.artifact,
      ...(outcome.ok && tracking.refs.length > 0 ? { refs: tracking.refs } : {}),
      ...(tracking.parts.length > 0 ? { parts: tracking.parts } : {}),
      score: verdict?.score,
      blockers: verdict?.blockers,
    });
  }).pipe(Effect.uninterruptible);
