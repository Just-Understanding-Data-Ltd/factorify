/**
 * One attempt at a run: what is going on in it, and when it can go no further.
 *
 * A branch that cannot go on (it waits, needs another worker, or must be retried) is blocked: its fiber
 * simply stays where it is, so it never disturbs its siblings and a race between waits has no winner
 * yet. The attempt is over when every branch is blocked, which is why the engine watches the fibers of
 * the workflow's own code as well as the steps and waits it was asked for.
 */
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberDiagnostics,
  Latch,
  Option,
  Schema,
  Scope,
  Semaphore,
  Supervisor,
} from "effect";
import { choiceOf } from "./settings";
import { describeFailure, WorkflowMistake, WorkflowStuck } from "./failure";
import { type JournalError, type RunJournal, StepError, type StepHost, type StepNotes, type StepReport } from "./journal";
import {
  type Artifact,
  type AskedAgent,
  ENTRY_NAME_HAS,
  type EntryError,
  type EntryKind,
  EntryNameSchema,
  type EntryOutcome,
  isNote,
  isTurnedAway,
  type LeaveRunInput,
  noteName,
  type OpenRun,
  MAX_STEP_PARTS,
  type PublishedRef,
  PublishedRefSchema,
  type StepPart,
  StepPartSchema,
  type StartStepReply,
  type Wait,
} from "./protocol";
import { type NamedStep, StepContext } from "./runtime";
import { outcomeOf } from "./values";

/** How long a step may take that does not say. Long enough for any real one. */
const STEP_TIMEOUT = Duration.hours(24);
/**
 * How much longer a step may take that waits for an agent, a media job or a command that pays somebody when its time
 * is up. That has the same limit, and knows whether it may be tried again: an agent that a key pays for may not.
 * It covers the minutes for which an answer is kept while the control plane is away, or it would be paid for again.
 */
const CALL_GRACE = Duration.minutes(5);
/** 23 days. A timer that is set for longer than 2^31 ms rings at once. */
const LONGEST_CALL_SEC = 2_000_000;

/** How long a workflow may wait for nothing the engine knows of: with all of its code blocked, and with a call of its own out. */
const BLOCKED_LIMIT_MS = 60_000;
const PENDING_LIMIT_MS = 3_600_000;
/** What a tool fails with that could not write to the journal. No fault of the step, so a policy of its own is not asked about it. */
const JOURNAL_UNAVAILABLE = "journal_unavailable";
/** How often it is asked whether a wait was answered while a step is under way beside it. */
const LISTEN_MS = 5_000;

/** Why the attempt stopped before the workflow ended. */
export type Stop = { readonly stop: "cancelled" } | { readonly stop: "leave"; readonly because: LeaveRunInput["because"] };

type Blocked =
  | { readonly reason: "waiting"; readonly name: string }
  | Exclude<LeaveRunInput["because"], { readonly reason: "waiting" }>
  /** The journal cannot be written. What is under way may still finish, but nothing new starts. */
  | { readonly reason: "broken"; readonly error: JournalError };

/** What came of doing something. A step that waits is to be done again from its start: `until` ends when it can go on. */
type Next = { readonly outcome: EntryOutcome } | { readonly blocked: Blocked } | { readonly until: Effect.Effect<void> };

/** A wait without an answer yet, with what hands one to its branch. */
interface Unanswered {
  readonly asked: Wait;
  /** Whether the journal holds it. Asked for before that, it could begin ahead of its turn in a replay. */
  isOpen: boolean;
  readonly told: Deferred.Deferred<EntryOutcome>;
}

/** A step under way, by the name of its first try, and what it waits for itself. */
interface StepUnderWay {
  readonly step: string;
  readonly open: Set<Unanswered>;
  /** The waits it is asking the journal for. */
  asking: number;
  readonly asked: Latch.Latch;
}
/** What the runs of a step within one attempt had cost together, and how long they took. Reported once, however often it was put down. */
interface Spent {
  runs: number;
  durationMs: number;
  costMillicents: number | undefined;
  providerId: string | undefined;
}

const isEntryName = Schema.is(EntryNameSchema);
const readRef = Schema.decodeEffect(PublishedRefSchema);
const readPart = Schema.decodeOption(StepPartSchema);
const InsideStep = Context.Reference<StepUnderWay | undefined>("@factorify/sdk/attempt/InsideStep", { defaultValue: () => undefined });

// Real time, so that a test's clock standing still cannot stop the engine from noticing things.
const pause = (ms: number) =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), ms);
    return Effect.sync(() => clearTimeout(timer));
  });

export interface Attempt {
  /** Say what is wrong with the workflow's code. Ends that code at once, so that it cannot swallow it. */
  readonly mistake: (message: string) => Effect.Effect<never>;
  /** Dies with the first mistake there is, and when the workflow is stuck. */
  readonly mistaken: Effect.Effect<never>;
  /** Take a name for something in this run. Using one twice is a mistake: the second would get the first one's value. */
  readonly claim: (name: string) => Effect.Effect<void>;
  readonly step: (step: NamedStep) => Effect.Effect<EntryOutcome>;
  readonly wait: (wait: Wait) => Effect.Effect<EntryOutcome>;
  /**
   * For the code of a step under way: how that waits for a timer or a child run. There is an answer once it has ended.
   * Without one the step is to interrupt itself, as Effect has it do, and is done again from its start when there is.
   */
  readonly inside: Effect.Effect<((wait: Wait) => Effect.Effect<Option.Option<EntryOutcome>>) | undefined>;
  /** The name the journal has for what the code keeps under this one: within a step it is a note of that. */
  readonly nameHere: (name: string) => Effect.Effect<string>;
  /** The signals the workflow has waited for and was not given. */
  readonly signalsGivenUp: () => ReadonlyArray<string>;
  /** The same failure of the workflow with the name of what failed with it, where it does not say that itself: the last one, if the code let more than one pass. */
  readonly traced: (error: EntryError) => EntryError;
  /** Keep an outcome the workflow's code came to by itself, unless one is kept already. */
  readonly record: (name: string, outcome: EntryOutcome) => Effect.Effect<void>;
  /** The outcome kept first of any of these, by this attempt or an earlier one. */
  readonly recall: (...asked: ReadonlyArray<{ readonly name: string; readonly kind: EntryKind }>) => Effect.Effect<Option.Option<EntryOutcome>>;
  /** Watches the fibers of the workflow's own code. */
  readonly fibers: FiberDiagnostics.FiberDiagnostics;
  /** Ends once the attempt can go no further. */
  readonly stopped: Effect.Effect<Stop, JournalError>;
}

export const makeAttempt = Effect.fnUntraced(function* (
  { journal, host }: { readonly journal: RunJournal; readonly host: StepHost },
  open: OpenRun,
  scope: Scope.Scope,
): Effect.fn.Return<Attempt> {
  const { runId, attempt } = journal;
  const fibers = yield* FiberDiagnostics.make();
  const outerSupervisor = yield* Supervisor.Supervisor;
  const over = yield* Deferred.make<Stop, JournalError>();
  /** Opened when something changes that may leave the attempt with nothing to do. */
  const stirred = yield* Latch.make();
  const blocked = new Set<Blocked>();
  let underWay = 0;
  let broken: JournalError | undefined;

  const wrong = yield* Deferred.make<never>();
  const mistake: Attempt["mistake"] = (message) => {
    const error = new WorkflowMistake({ message });
    // Compensations run after that code has ended, so theirs still have to fail here.
    return Effect.andThen(Deferred.die(wrong, error), Effect.die(error));
  };

  // Names.

  const names = new Set<string>();
  const claim: Attempt["claim"] = (name) =>
    Effect.gen(function* () {
      if (yield* InsideStep) {
        return yield* mistake(`"${name}" is inside a step. Steps and waits belong in the workflow, between steps: in one, only a DurableClock and the execute of another workflow can wait`);
      }
      if (!isEntryName(name)) {
        return yield* mistake(`"${name}" cannot be a name: use up to 120 ${ENTRY_NAME_HAS}, starting with a letter or digit`);
      }
      if (isNote(name)) return yield* mistake(`"${name}" cannot be a name: "##" is for what a step keeps while it is under way`);
      if (names.has(name)) return yield* mistake(`Two things in this run are named "${name}". Number the ones in a loop, like "${name}-1"`);
      names.add(name);
    });

  // Replay.

  const kept = new Map(open.finished.map(({ name, kind, outcome }, position) => [name, { position, kind, outcome }]));
  const keep = (name: string, kind: EntryKind, outcome: EntryOutcome) => {
    if (!kept.has(name)) kept.set(name, { position: kept.size, kind, outcome });
  };
  /** Positions in the order of finishing, lowest first, that nothing has asked for yet. */
  // The workflow never asks for a step's notes.
  const unasked = new Set(open.finished.flatMap(({ name }, position) => (isNote(name) ? [] : [position])));
  const held = new Map<number, Deferred.Deferred<void>>();
  /** Set when a replay of the very same code may leave out something finished, so that nothing is said of it. */
  let mayLeaveOut = false;
  /** What a new entry comes instead of, when the workflow has gone another way than this run did before. */
  const leftOut = (): { readonly insteadOf?: string } => {
    const [earliest] = unasked;
    const entry = earliest === undefined || mayLeaveOut ? undefined : open.finished[earliest];
    return entry ? { insteadOf: entry.name } : {};
  };
  /** The signals the workflow waited for, in this attempt or an earlier one. */
  const signals = new Set(open.finished.flatMap(({ name, kind }) => (kind === "signal" ? [name] : [])));
  /** The positions of what the workflow was given. */
  const given = new Set<number>();
  const give = ({ position, outcome }: { readonly position: number; readonly outcome: EntryOutcome }): Option.Option<EntryOutcome> => {
    given.add(position);
    return Option.some(outcome);
  };
  /**
   * Opened when the workflow's code is back where it was. Nothing new starts before that, or a step that
   * lost a race, or was stopped by a sibling's failure, would start again only to be stopped again.
   * Closed again when something new is asked for before all that finished was: a step that a resumed run
   * tries again can come before a race that is long decided.
   */
  const caughtUp = yield* Latch.make(unasked.size === 0);
  let replaying = unasked.size > 0;

  /**
   * The next one to answer: the earliest there is. When the workflow waits for nothing else, it is the
   * earliest that was asked for: a step that was tried again finished after what follows it, and a run that
   * took another path no longer asks for all there is.
   */
  const nextHeld = (idle: boolean): number | undefined => {
    const [earliest] = unasked;
    if (earliest !== undefined && held.has(earliest)) return earliest;
    return idle && held.size > 0 ? Math.min(...held.keys()) : undefined;
  };
  const answerHeld = (position: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      const turn = held.get(position);
      held.delete(position);
      unasked.delete(position);
      // Its step was under way here when it ran, so the workflow has its time again.
      quietSince = undefined;
      return turn === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(turn, undefined));
    });

  /**
   * Finished entries answer in the order they finished, whatever order they are asked in. So a race
   * that a timer once won is won by the timer again, even if the review it raced was approved since.
   * One at a time, so that what follows from one happens before the next, as it did when they finished.
   */
  const recall: Attempt["recall"] = (...asked) =>
    Effect.gen(function* () {
      for (const { name, kind } of asked) {
        const was = kept.get(name)?.kind ?? kind;
        if (was !== kind) return yield* mistake(`"${name}" is kept as "${was}" in this run, and the workflow asks for it as "${kind}". Raise its version for a change like this`);
      }
      const [entry, ...others] = asked.flatMap(({ name }) => kept.get(name) ?? []).sort((a, b) => a.position - b.position);
      if (entry === undefined) return Option.none();
      // One name can have been answered from inside and outside, and a race that is decided does not run its branches again.
      if (others.length > 0 || asked.some(({ name }) => name.startsWith("raceAll/"))) mayLeaveOut = true;
      const { position } = entry;
      if (!unasked.has(position)) return give(entry);
      const turn = held.get(position) ?? (yield* Deferred.make<void>());
      held.set(position, turn);
      stirred.openUnsafe();
      yield* Effect.interruptible(Deferred.await(turn)).pipe(
        // Its branch lost a race: nothing will ask again, so it must not hold up the ones after it.
        Effect.onInterrupt(() => {
          held.delete(position);
          unasked.delete(position);
          stirred.openUnsafe();
          return Deferred.succeed(turn, undefined);
        }),
      );
      return give(entry);
    });

  // Doing things.

  /**
   * Do something that ends by itself. It gets a fiber of its own in the attempt's scope, so stopping the
   * attempt reaches it at once, and one that `fibers` does not see: that watches the workflow's code only.
   */
  const during = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        underWay += 1;
        quietSince = undefined;
        return Effect.provideService(Effect.forkIn(work, scope, { startImmediately: true }), Supervisor.Supervisor, outerSupervisor);
      }),
      Fiber.join,
      (fiber) =>
        Effect.andThen(
          Fiber.interrupt(fiber),
          Effect.sync(() => {
            underWay -= 1;
            stirred.openUnsafe();
          }),
        ),
    );

  const onJournalError = (error: JournalError): Effect.Effect<Next> => {
    if (error.reason === "lease_lost") return Effect.andThen(Deferred.fail(over, error), Effect.never);
    broken ??= error;
    return Effect.succeed({ blocked: { reason: "broken", error } });
  };

  /** Interruptible even inside a compensation, which otherwise is not: the attempt must be able to end here. */
  const stayBlocked = (why: Blocked): Effect.Effect<EntryOutcome> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        blocked.add(why);
        stirred.openUnsafe();
      }),
      () => Effect.interruptible(Effect.never),
      () => Effect.sync(() => blocked.delete(why)),
    );

  /** The outcome kept under the name, or that of doing the work now. */
  const answer = ({ name, kind }: { readonly name: string; readonly kind: EntryKind }, work: Effect.Effect<Next, JournalError>): Effect.Effect<EntryOutcome> =>
    Effect.gen(function* () {
      const before = yield* recall({ name, kind });
      if (Option.isSome(before)) return before.value;
      if (unasked.size > 0) {
        replaying = true;
        caughtUp.closeUnsafe();
        stirred.openUnsafe();
      }
      yield* Effect.interruptible(caughtUp.await);
      if (broken) return yield* stayBlocked({ reason: "broken", error: broken });
      const doIt = during(Effect.catchTag(work, "JournalError", onJournalError));
      let next = yield* doIt;
      while ("until" in next) {
        yield* next.until;
        next = yield* doIt;
      }
      if ("blocked" in next) return yield* stayBlocked(next.blocked);
      // What was reported before may have been kept although no answer came, so only a replay knows what came first.
      if (broken) return yield* stayBlocked({ reason: "broken", error: broken });
      keep(name, kind, next.outcome);
      return next.outcome;
    });

  // One save or wait at a time, so what the control plane kept first is also what the workflow sees first.
  const saving = yield* Semaphore.make(1);
  const unanswered = new Set<Unanswered>();
  /**
   * A timer, a signal or a child run can end while this attempt holds the run, and only the journal knows.
   * A replay sees that before whatever ended after it, so the workflow must see it first now as well.
   */
  const tellEarlier = (name: string): Effect.Effect<void, JournalError> =>
    Effect.gen(function* () {
      if (unanswered.size === 0 || broken) return;
      const { finished } = yield* journal.open;
      for (const earlier of finished) {
        if (earlier.name === name) return;
        const waits = [...unanswered].filter(({ asked }) => asked.name === earlier.name);
        if (waits.length === 0) continue;
        keep(earlier.name, earlier.kind, earlier.outcome);
        for (const wait of waits) yield* Deferred.succeed(wait.told, earlier.outcome);
        yield* FiberDiagnostics.settle(fibers);
      }
    });
  /** Goes on when its step is interrupted, since the work is done and paid for, but not when the attempt ends. */
  const save = (finished: Parameters<RunJournal["finishStep"]>[0]): Effect.Effect<Next, JournalError> =>
    Effect.forkIn(saving.withPermit(Effect.tap(journal.finishStep(finished), () => tellEarlier(finished.name))), scope, { startImmediately: true }).pipe(
      Effect.flatMap(Fiber.join),
      Effect.uninterruptible,
      Effect.map((reply): Next => {
        if (reply.next === "continue") return { outcome: reply.outcome };
        const error = finished.outcome.ok ? { signature: "retry", message: "A retry was asked for" } : finished.outcome.error;
        return { blocked: { reason: "retry", step: finished.name, error } };
      }),
    );

  type Entry = Pick<NamedStep, "name" | "kind" | "needs">;
  type Begun = Extract<StartStepReply, { readonly next: "run" }>;
  const begin = (asked: Parameters<RunJournal["startStep"]>[0]): Effect.Effect<{ readonly outcome: EntryOutcome } | Begun, JournalError> =>
    Effect.flatMap(journal.startStep(asked), (reply) => {
      if (reply.next === "cancel") return Effect.andThen(Deferred.succeed(over, { stop: "cancelled" }), Effect.interruptible(Effect.never));
      return Effect.succeed(reply.next === "finished" ? { outcome: reply.outcome } : reply);
    });
  const start = ({ name, kind, needs }: Entry, work: (begun: Begun) => Effect.Effect<Next, JournalError>): Effect.Effect<Next, JournalError> =>
    Effect.flatMap(Effect.suspend(() => begin({ name, kind, needs, ...leftOut() })), (begun) => ("outcome" in begun ? Effect.succeed(begun) : work(begun)));

  /** A tool must not go on without the journal: what it starts and pays for would be forgotten. */
  const journalled = <A>(call: Effect.Effect<A, JournalError>): Effect.Effect<A, StepError> =>
    Effect.catch(call, (error) => {
      if (error.reason === "lease_lost") return Effect.andThen(Deferred.fail(over, error), Effect.interruptible(Effect.never));
      broken ??= error;
      return new StepError({ signature: JOURNAL_UNAVAILABLE, message: error.message, retryable: true });
    });

  const notesOf = (step: string): StepNotes => {
    const read = (key: string): Option.Option<Schema.Json> => {
      const outcome = kept.get(noteName(step, key))?.outcome;
      return outcome?.ok ? Option.some(outcome.value) : Option.none();
    };
    return {
      read: (key) => Effect.sync(() => read(key)),
      once: (key, work) =>
        Effect.gen(function* () {
          const before = read(key);
          if (Option.isSome(before)) return before.value;
          const name = noteName(step, key);
          if (!isEntryName(name)) return yield* new StepError({ signature: "name_too_long", message: `The name of step "${step}" leaves no room to keep "${key}" with it` });
          const begun = yield* journalled(broken ? Effect.fail(broken) : Effect.interruptible(begin({ name, kind: "step", needs: [] })));
          if ("outcome" in begun) return yield* keepNote(name, begun.outcome);
          const startedAt = yield* Clock.currentTimeMillis;
          const { value, cost } = yield* work;
          const durationMs = (yield* Clock.currentTimeMillis) - startedAt;
          const outcome: EntryOutcome = { ok: true, value };
          // Also when the attempt ends meanwhile: what was paid for must be found again.
          const saved = yield* journalled(
            saving.withPermit(journal.finishStep({ name, kind: "step", outcome, durationMs, costMillicents: cost?.millicents, providerId: cost?.providerId })),
          );
          return yield* keepNote(name, saved.next === "continue" ? saved.outcome : outcome);
        }).pipe(Effect.uninterruptible),
    };
  };
  const keepNote = (name: string, outcome: EntryOutcome): Effect.Effect<Schema.Json, StepError> => {
    keep(name, "step", outcome);
    return outcome.ok ? Effect.succeed(outcome.value) : new StepError(outcome.error);
  };

  const asking = yield* Semaphore.make(1);
  /** Steps that have room or wait for it here. */
  let staying = 0;
  /**
   * With nothing else of this run under way, a full worker queue hands the run on instead of keeping it here.
   * Decided one step at a time: of several parallel steps the first gets room, and the others wait for it.
   */
  const takeRoom = (needs: ReadonlyArray<string>): Effect.Effect<"taken" | "elsewhere", never, Scope.Scope> =>
    Effect.gen(function* () {
      let counted = false;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (counted) staying -= 1;
        }),
      );
      const count = () => {
        counted = true;
        staying += 1;
      };
      const alone = yield* asking.withPermit(
        Effect.suspend(() => {
          if (staying === 0) return Effect.asSome(Effect.tap(host.takeRoom(needs, { wait: false }), (room) => Effect.sync(() => room === "taken" && count())));
          count();
          return Effect.succeedNone;
        }),
      );
      return Option.isSome(alone) ? alone.value : yield* host.takeRoom(needs, { wait: true });
    });

  const tookTooLong = (timeout: Duration.Input) =>
    new StepError({ signature: "step_timeout", message: `It had not ended after ${Duration.format(Duration.fromInputUnsafe(timeout))}, the most it may take`, retryable: true });
  /** One that hangs is stopped like one that failed for now, so what it had cost is kept and its places are free. */
  const inTime = ({ perform, timeout = STEP_TIMEOUT }: NamedStep, isCalling: () => boolean): NamedStep["perform"] =>
    Effect.sleep(timeout).pipe(
      Effect.andThen(Effect.suspend(() => (isCalling() ? Effect.sleep(CALL_GRACE) : Effect.void))),
      Effect.andThen(tookTooLong(timeout)),
      Effect.raceFirst(perform),
    );
  /** How long a call may take: what is left of its step's timeout and `more`, or its own limit when that is shorter. */
  const limitOf = (step: NamedStep, startedAt: number, timeoutSec: number | undefined, more = Duration.zero): Effect.Effect<{ readonly timeoutSec?: number }, StepError> => {
    if (step.timeout === undefined && timeoutSec === undefined) return Effect.succeed({});
    const { timeout = STEP_TIMEOUT } = step;
    return Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const left = Math.ceil((startedAt + Duration.toMillis(Duration.fromInputUnsafe(timeout)) - now) / 1000);
      return left > 0 ? Effect.succeed({ timeoutSec: Math.min(left + Duration.toSeconds(more), timeoutSec ?? LONGEST_CALL_SEC, LONGEST_CALL_SEC) }) : tookTooLong(timeout);
    });
  };

  /** What a step failed with. Its own name is not told, as the entry has that already. */
  const failureOf = (name: string, cause: Cause.Cause<Effect.Error<NamedStep["perform"]>>): EntryError => {
    const { step, ...error } = describeFailure(cause);
    const isRetryable = cause.reasons.some((reason) => Cause.isFailReason(reason) && reason.error._tag === "StepError" && reason.error.retryable === true);
    return { ...error, ...(step === undefined || step === name ? {} : { step }), ...(isRetryable ? { retryable: true } : {}) };
  };

  /** Run the handler and save what came of it. Uninterruptible, but for the handler itself. */
  const perform = (step: NamedStep, { runSpentMillicents, spendLimit, unpriced, startedBefore = false, feedback: told }: Begun, spent: Spent): Effect.Effect<Next, JournalError> =>
    Effect.gen(function* () {
      const { name, kind } = step;
      const first = step.tryOf ?? name;
      const underWayHere: StepUnderWay = { step: first, open: new Set(), asking: 0, asked: Latch.makeUnsafe() };
      const wasBegun = startedBefore || first !== name || spent.runs > 0;
      spent.runs += 1;
      const startedAt = yield* Clock.currentTimeMillis;
      let sessionId: string | undefined;
      let artifact: Artifact | undefined;
      const agents: Array<AskedAgent> = [];
      const refs: Array<PublishedRef> = [];
      const parts: Array<StepPart> = [];
      let calls = 0;
      const call = <A>(timeoutSec: number | undefined, work: (limit: { readonly timeoutSec?: number }) => Effect.Effect<A, StepError>): Effect.Effect<A, StepError> =>
        Effect.flatMap(limitOf(step, startedAt, timeoutSec), (limit) =>
          Effect.acquireUseRelease(Effect.sync(() => (calls += 1)), () => work(limit), () => Effect.sync(() => (calls -= 1))),
        );
      /** The journal would refuse the step's finished work together with a sum that is no number. */
      const numbered =
        (add: StepReport["addCost"]): StepReport["addCost"] =>
        (cost) =>
          Number.isFinite(cost.millicents) ? add(cost) : Effect.logWarning(`Step "${name}" of run ${runId} says it cost ${cost.millicents}, which is no number. That is not counted`);
      const report: StepReport = {
        addCost: numbered((cost) =>
          Effect.sync(() => {
            spent.costMillicents = (spent.costMillicents ?? 0) + cost.millicents;
            spent.providerId = cost.providerId ?? spent.providerId;
          }),
        ),
        setSession: (id) =>
          Effect.sync(() => {
            sessionId = id;
          }),
      };
      // An older control plane only says it when the run is opened.
      const feedback = told ?? (open.feedback?.step === first ? open.feedback : undefined);
      const exit = yield* host.tools({ name, needs: step.needs, run: open, runSpentMillicents, spendLimit, unpriced, feedback, report, notes: notesOf(first) }).pipe(
        Effect.flatMap((tools) =>
          Effect.provideService(inTime(step, () => calls > 0), StepContext, {
            runId,
            step: name,
            attempt,
            arm: open.arm,
            idempotencyKey: `${runId}/${first}`,
            startedBefore: wasBegun,
            feedback,
            addCost: numbered(tools.addCost),
            publishRef: (ref) =>
              readRef(ref).pipe(
                Effect.mapError(({ message }) => new StepError({ signature: "invalid_external_ref", message })),
                Effect.tap((published) => Effect.sync(() => refs.push(published))),
              ),
            // What a step says of its parts is told for the figures alone, so nothing of it stops the step.
            recordPart: (part) =>
              Effect.sync(() => {
                const read = readPart(part);
                if (Option.isSome(read) && parts.length < MAX_STEP_PARTS) parts.push(read.value);
              }),
            tools: {
              folder: tools.folder,
              ...(tools.isAtReserve ? { isAtReserve: tools.isAtReserve } : {}),
              ...(tools.stopsAtReserve ? { stopsAtReserve: tools.stopsAtReserve } : {}),
              askAgent: (ask) =>
                call(ask.timeoutSec, (limit) => {
                  const { standsInFor } = ask;
                  const besides = { ...(ask.tools ? { tools: ask.tools.map(({ name }) => name) } : {}), ...(standsInFor ? { standsInFor } : {}) };
                  const place = agents.push({ ...choiceOf(ask), ...besides }) - 1;
                  return tools.askAgent({ ...ask, ...limit }).pipe(
                    Effect.tap(({ thread }) =>
                      Effect.sync(() => {
                        agents[place] = { ...choiceOf(thread), ...besides };
                      }),
                    ),
                    Effect.tapError(({ signature: failedWith }) =>
                      Effect.sync(() => {
                        agents[place] = { ...choiceOf(ask), ...besides, failedWith };
                      }),
                    ),
                  );
                }),
              runCommand: (run) =>
                // One that pays nobody can be tried again when the step's time is up, so it is the step that is stopped then, before its own limit comes.
                run.spends === undefined
                  ? Effect.flatMap(limitOf(step, startedAt, run.timeoutSec, CALL_GRACE), (limit) => tools.runCommand({ ...run, ...limit }))
                  : call(run.timeoutSec, (limit) => tools.runCommand({ ...run, ...limit })),
              generateMedia: (request, waiting) => call(waiting?.timeoutSec, (limit) => tools.generateMedia(request, limit)),
              publishFile: (path) =>
                Effect.tap(tools.publishFile(path), (published) =>
                  Effect.sync(() => {
                    artifact = published;
                  }),
                ),
              storeFolder: tools.storeFolder,
            },
          }),
        ),
        Effect.scoped,
        Effect.provideService(InsideStep, underWayHere),
        Effect.interruptible,
        Effect.exit,
      );
      spent.durationMs += (yield* Clock.currentTimeMillis) - startedAt;
      const { costMillicents, providerId, durationMs } = spent;
      // What it had cost by the time it was stopped is spent all the same, and so is the time in which it held its place on
      // the machine. Less than nothing corrects an estimate noted before.
      const hasMore = (costMillicents ?? 0) !== 0 || step.needs.length > 0;
      const tellStopped = hasMore ? Effect.ignore(journal.stopStep({ name, costMillicents: costMillicents ?? 0, providerId, durationMs })) : Effect.void;
      const stopWaiting = Effect.sync(() => {
        for (const each of underWayHere.open) unanswered.delete(each);
      });
      if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)) {
        // Ends here, with nothing saved, when a sibling's failure or the end of the attempt stopped the
        // step. Otherwise the handler interrupted itself: because it waits, or else that is a failure like any other.
        yield* Effect.interruptible(Effect.void).pipe(Effect.onInterrupt(() => Effect.andThen(stopWaiting, tellStopped)));
        if (Cause.hasInterruptsOnly(exit.cause)) {
          if (broken) return yield* Effect.as(stopWaiting, { blocked: { reason: "broken", error: broken } } satisfies Next);
          if (underWayHere.open.size > 0) {
            const until = Effect.raceAllFirst(
              [...underWayHere.open].map(({ asked, told }) => Effect.raceFirst(stayBlocked({ reason: "waiting", name: asked.name }), Deferred.await(told))),
            );
            return { until: Effect.asVoid(Effect.interruptible(until)).pipe(Effect.onInterrupt(() => tellStopped), Effect.ensuring(stopWaiting)) } satisfies Next;
          }
        }
      }
      yield* stopWaiting;
      const failures = Exit.isFailure(exit) ? exit.cause.reasons.flatMap((reason) => (Cause.isFailReason(reason) && reason.error._tag === "StepError" ? [reason.error] : [])) : [];
      const needs = failures.flatMap((failure) => failure.needs ?? []);
      // Nothing is saved, so the step starts again where it can be done.
      if (needs.length > 0) return { blocked: { reason: "elsewhere", step: name, needs } } satisfies Next;
      const outcome: EntryOutcome = Exit.isSuccess(exit) ? outcomeOf(exit.value.value) : { ok: false, error: failureOf(name, exit.cause) };
      const verdict = Exit.isSuccess(exit) ? exit.value : undefined;
      return yield* save({
        name,
        kind,
        outcome,
        retryable: failures.some(({ retryable, signature }) => retryable === true && (step.isRetried !== true || isTurnedAway(signature) || signature === JOURNAL_UNAVAILABLE)),
        durationMs,
        costMillicents,
        providerId,
        sessionId,
        ...(agents.length > 0 ? { agents } : {}),
        artifact,
        ...(outcome.ok && refs.length > 0 ? { refs } : {}),
        ...(parts.length > 0 ? { parts } : {}),
        score: verdict?.score,
        blockers: verdict?.blockers,
      });
    }).pipe(Effect.uninterruptible);

  const step: Attempt["step"] = (named) =>
    Effect.suspend(() => {
      const spent: Spent = { runs: 0, durationMs: 0, costMillicents: undefined, providerId: undefined };
      return answer(
        named,
        Effect.scoped(
          Effect.flatMap(
            takeRoom(named.needs),
            (room): Effect.Effect<Next, JournalError> =>
              room === "elsewhere"
                ? Effect.succeed({ blocked: { reason: "elsewhere", step: named.name, needs: named.needs } })
                : start(named, (begun) => perform(named, begun, spent)),
          ),
        ),
      );
    });

  const nameHere: Attempt["nameHere"] = (name) => Effect.map(InsideStep, (here) => (here === undefined ? name : noteName(here.step, name)));

  const waitIn = (here: StepUnderWay, wait: Wait): Effect.Effect<Option.Option<EntryOutcome>> =>
    Effect.gen(function* () {
      const asked = { ...wait, name: noteName(here.step, wait.name) };
      if (isNote(wait.name) || !isEntryName(asked.name)) {
        return yield* mistake(`"${wait.name}" cannot be a name inside the step "${here.step}": the two together have up to 118 ${ENTRY_NAME_HAS}`);
      }
      const before = kept.get(asked.name);
      if (before) return Option.some(before.outcome);
      here.asking += 1;
      here.asked.closeUnsafe();
      const reply = yield* saving.withPermit(journal.askWait(asked)).pipe(
        Effect.catch((error) => Effect.map(onJournalError(error), () => undefined)),
        Effect.ensuring(
          Effect.sync(() => {
            here.asking -= 1;
            if (here.asking === 0) here.asked.openUnsafe();
          }),
        ),
      );
      if (reply?.state === "ready") {
        keep(asked.name, asked.kind, reply.outcome);
        return Option.some(reply.outcome);
      }
      if (reply?.state === "cancelled") {
        yield* Deferred.succeed(over, { stop: "cancelled" });
        return yield* Effect.interruptible(Effect.never);
      }
      if (reply) {
        const mine: Unanswered = { asked, isOpen: true, told: Deferred.makeUnsafe() };
        unanswered.add(mine);
        here.open.add(mine);
      }
      // Whatever else the step asks for side by side with this is under way before it stops.
      yield* Effect.yieldNow;
      while (here.asking > 0) yield* Effect.andThen(here.asked.await, Effect.yieldNow);
      return Option.none();
    });
  const inside: Attempt["inside"] = Effect.map(InsideStep, (here) => here && ((wait) => waitIn(here, wait)));

  /** Ends the run when a review names a step to go back to that there is none of, before anybody is asked. */
  const checkRewind = (asked: Wait): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (asked.kind !== "review" || asked.rewindTo === undefined) return;
      // A step that begins beside the review may be asked for after it.
      yield* FiberDiagnostics.settle(fibers);
      const there = [...new Set([...kept.keys(), ...names])].filter((name) => name !== asked.name && !isNote(name));
      if (there.includes(asked.rewindTo)) return;
      const which = there.length === 0 ? "It has none yet" : `It has: "${there.join('", "')}"`;
      return yield* mistake(`The review "${asked.name}" goes back to "${asked.rewindTo}" (rewindTo), and the run has no step of that name. ${which}`);
    });

  const wait: Attempt["wait"] = (asked) =>
    Effect.suspend(() => {
      const { name } = asked;
      const mine: Unanswered = { asked, isOpen: false, told: Deferred.makeUnsafe() };
      const ask = Effect.gen(function* () {
        yield* checkRewind(asked);
        const reply = yield* journal.askWait(asked, leftOut().insteadOf);
        if (reply.state === "ready") {
          yield* tellEarlier(name);
          return { outcome: reply.outcome } satisfies Next;
        }
        if (reply.state === "cancelled") yield* Deferred.succeed(over, { stop: "cancelled" });
        mine.isOpen = true;
        return { blocked: { reason: "waiting", name } } satisfies Next;
      });
      if (asked.kind === "signal") signals.add(name);
      // One that ended before this attempt is answered in its turn, like everything that did.
      if (!kept.has(name)) unanswered.add(mine);
      // Can be stopped inside a compensation too, where the two would run on when the attempt ends.
      return Effect.interruptible(Effect.raceFirst(Deferred.await(mine.told), answer(asked, saving.withPermit(ask)))).pipe(
        Effect.tap(() => Effect.sync(() => Option.map(Option.fromUndefinedOr(kept.get(name)), give))),
        Effect.ensuring(Effect.sync(() => unanswered.delete(mine))),
      );
    });

  const record: Attempt["record"] = (name, outcome) =>
    Effect.asVoid(answer({ name, kind: "step" }, start({ name, kind: "step", needs: [] }, () => save({ name, kind: "step", outcome, durationMs: 0 }))));

  // The end of the attempt.

  const reasonToStop = (): Effect.Effect<Stop, JournalError> | undefined => {
    if (broken) return Effect.fail(broken);
    const reasons = [...blocked];
    const because = reasons.find((each) => each.reason === "retry") ?? reasons.find((each) => each.reason === "elsewhere");
    const waits = [...new Set(reasons.flatMap((each) => (each.reason === "waiting" ? [each.name] : [])))];
    if (because) return Effect.succeed({ stop: "leave", because: because.reason === "elsewhere" && waits.length > 0 ? { ...because, waits } : because });
    return waits.length > 0 ? Effect.succeed({ stop: "leave", because: { reason: "waiting", names: waits } }) : undefined;
  };

  /** Since when the workflow has waited for something the engine does not know of, and since when all of its code was blocked as well. */
  let quietSince: { readonly at: number; blockedAt: number | undefined } | undefined;
  const endWhenStuck = (idle: boolean): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      quietSince ??= { at: now, blockedAt: undefined };
      quietSince.blockedAt = idle ? (quietSince.blockedAt ?? now) : undefined;
      const isBlocked = now - (quietSince.blockedAt ?? now) >= BLOCKED_LIMIT_MS;
      if (!isBlocked && now - quietSince.at < PENDING_LIMIT_MS) return;
      // In a replay there can be more that finished, which the workflow has not come to.
      const last = [...kept].filter(([name, { position }]) => !isNote(name) && !unasked.has(position)).at(-1);
      const where = last === undefined ? "from its start" : `after "${last[0]}"`;
      const message = `The workflow has waited ${isBlocked ? "a minute" : "an hour"} ${where} for something that is no step and no wait. Wait with sleep, waitForSignal or humanReview, and call what is outside in a step`;
      yield* Deferred.die(wrong, new WorkflowStuck({ message }));
    });

  const nothingLeftToDo: Effect.Effect<Stop, JournalError> = Effect.gen(function* () {
    while (true) {
      stirred.closeUnsafe();
      yield* FiberDiagnostics.settle(fibers);
      const { started, running, pending } = FiberDiagnostics.statsUnsafe(fibers);
      // Before the first fiber starts, the workflow has not been called yet.
      const idle = started > 0 && running === 0 && pending === 0;
      const next = running === 0 ? nextHeld(idle) : undefined;
      if (next !== undefined) {
        // A branch that is busy with something of its own may lose its race before it asks for what it once did.
        if (!idle) mayLeaveOut = true;
        yield* answerHeld(next);
        continue;
      }
      // With every entry handed out, code that is busy with something slow between steps need not hold up the rest.
      if (replaying && started > 0 && running === 0 && held.size === 0 && (idle || unasked.size === 0)) {
        replaying = false;
        yield* caughtUp.open;
        continue;
      }
      const stop = idle && underWay === 0 ? reasonToStop() : undefined;
      if (stop) return yield* stop;
      if (started > 0 && running === 0 && underWay === 0 && held.size === 0) yield* endWhenStuck(idle);
      yield* Effect.raceFirst(stirred.await, pause(idle ? 1000 : 10));
    }
  });

  /**
   * Only the journal knows that a timer rang, a signal came or a child run ended, and the step beside that wait may
   * lose its race by it. So the journal is asked while such a step is under way. Asking for an open wait again changes nothing.
   */
  const askAgain = Effect.gen(function* () {
    for (const { asked, isOpen } of underWay > 0 ? [...unanswered] : []) {
      if (!isOpen) continue;
      const { state } = yield* journal.askWait(asked);
      if (state !== "ready") continue;
      // No entry has the name "", so it tells of all there are, in their order.
      return yield* saving.withPermit(tellEarlier(""));
    }
  });
  const listen: Effect.Effect<never, JournalError> = pause(LISTEN_MS).pipe(
    Effect.andThen(askAgain),
    // A journal out of reach is asked again. The step's own save says so when that lasts.
    Effect.catch((error) => (error.reason === "lease_lost" ? Effect.fail(error) : Effect.void)),
    Effect.forever,
  );

  const signalsGivenUp = () => [...signals].filter((name) => !given.has(kept.get(name)?.position ?? -1));

  const traced: Attempt["traced"] = (error) => {
    if (error.step !== undefined || error.failure === undefined) return error;
    const failure = JSON.stringify(error.failure);
    const from = [...kept].filter(([, { outcome }]) => !outcome.ok && JSON.stringify(outcome.error.failure) === failure).at(-1);
    return from === undefined ? error : { ...error, step: from[0] };
  };

  return { mistake, mistaken: Deferred.await(wrong), claim, step, wait, inside, nameHere, signalsGivenUp, traced, record, recall, fibers, stopped: Effect.raceAllFirst([Deferred.await(over), nothingLeftToDo, listen]) };
});
