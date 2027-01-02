/**
 * One attempt at a run: what is going on in it, and when it can go no further.
 *
 * A branch that cannot go on (it waits, needs another worker, or must be retried) is blocked: its fiber
 * simply stays where it is, so it never disturbs its siblings and a race between waits has no winner
 * yet. The attempt is over when every branch is blocked, which is why the engine watches the fibers of
 * the workflow's own code as well as the steps and waits it was asked for.
 */
import {
  Clock,
  Deferred,
  Effect,
  Fiber,
  FiberDiagnostics,
  Latch,
  Option,
  Schema,
  Scope,
  Semaphore,
  Supervisor,
} from "effect";
import { makeReplayCoordinator, type ReplayCoordinator } from "./attempt-replay";
import {
  type Begun,
  type Blocked,
  InsideStep,
  JOURNAL_UNAVAILABLE,
  type Next,
  performStep,
  type Spent,
  type StepUnderWay,
  type Unanswered,
} from "./attempt-step";
import { WorkflowMistake, WorkflowStuck } from "./failure";
import { type JournalError, type RunJournal, StepError, type StepHost, type StepNotes } from "./journal";
import {
  ENTRY_NAME_HAS,
  type EntryError,
  type EntryKind,
  EntryNameSchema,
  type EntryOutcome,
  isNote,
  type LeaveRunInput,
  noteName,
  type OpenRun,
  type Wait,
} from "./protocol";
import type { NamedStep } from "./runtime";

/** How long a workflow may wait for nothing the engine knows of: with all of its code blocked, and with a call of its own out. */
const BLOCKED_LIMIT_MS = 60_000;
const PENDING_LIMIT_MS = 3_600_000;
/** How often it is asked whether a wait was answered while a step is under way beside it. */
const LISTEN_MS = 5_000;

/** Why the attempt stopped before the workflow ended. */
export type Stop = { readonly stop: "cancelled" } | { readonly stop: "leave"; readonly because: LeaveRunInput["because"] };

const isEntryName = Schema.is(EntryNameSchema);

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

const reasonToStop = (
  broken: JournalError | undefined,
  blocked: ReadonlySet<Blocked>,
): Effect.Effect<Stop, JournalError> | undefined => {
  if (broken) return Effect.fail(broken);
  const reasons = [...blocked];
  const because = reasons.find((each) => each.reason === "retry") ?? reasons.find((each) => each.reason === "elsewhere");
  const waits = [...new Set(reasons.flatMap((each) => (each.reason === "waiting" ? [each.name] : [])))];
  if (because) {
    return Effect.succeed({
      stop: "leave",
      because: because.reason === "elsewhere" && waits.length > 0 ? { ...because, waits } : because,
    });
  }
  return waits.length > 0 ? Effect.succeed({ stop: "leave", because: { reason: "waiting", names: waits } }) : undefined;
};

/** Coordinated single-slot room admission so the first step takes a worker slot without blocking others. */
const makeRoomTaker = (host: StepHost, asking: Semaphore.Semaphore) => {
  let staying = 0;
  return (needs: ReadonlyArray<string>): Effect.Effect<"taken" | "elsewhere", never, Scope.Scope> =>
    Effect.gen(function* () {
      let counted = false;
      yield* Effect.addFinalizer(() => Effect.sync(() => { if (counted) staying -= 1; }));
      const count = () => {
        counted = true;
        staying += 1;
      };
      const alone = yield* asking.withPermit(
        Effect.suspend(() => {
          if (staying === 0) {
            return Effect.asSome(Effect.tap(host.takeRoom(needs, { wait: false }), (room) => Effect.sync(() => room === "taken" && count())));
          }
          count();
          return Effect.succeedNone;
        }),
      );
      return Option.isSome(alone) ? alone.value : yield* host.takeRoom(needs, { wait: true });
    });
};

const makeStepNotes = (deps: {
  readonly journal: RunJournal;
  readonly replay: ReplayCoordinator;
  readonly saving: Semaphore.Semaphore;
  readonly getBroken: () => JournalError | undefined;
  readonly begin: (asked: Parameters<RunJournal["startStep"]>[0]) => Effect.Effect<{ readonly outcome: EntryOutcome } | Begun, JournalError>;
  readonly journalled: <A>(call: Effect.Effect<A, JournalError>) => Effect.Effect<A, StepError>;
}) => {
  const { journal, replay, saving, getBroken, begin, journalled } = deps;
  const keepNote = (name: string, outcome: EntryOutcome): Effect.Effect<Schema.Json, StepError> => {
    replay.keep(name, "step", outcome);
    return outcome.ok ? Effect.succeed(outcome.value) : new StepError(outcome.error);
  };
  return (stepName: string): StepNotes => {
    const read = (key: string): Option.Option<Schema.Json> => {
      const outcome = replay.kept.get(noteName(stepName, key))?.outcome;
      return outcome?.ok ? Option.some(outcome.value) : Option.none();
    };
    return {
      read: (key) => Effect.sync(() => read(key)),
      once: (key, work) =>
        Effect.gen(function* () {
          const before = read(key);
          if (Option.isSome(before)) return before.value;
          const name = noteName(stepName, key);
          if (!isEntryName(name)) return yield* new StepError({ signature: "name_too_long", message: `The name of step "${stepName}" leaves no room to keep "${key}" with it` });
          const broken = getBroken();
          const begun = yield* journalled(broken ? Effect.fail(broken) : Effect.interruptible(begin({ name, kind: "step", needs: [] })));
          if ("outcome" in begun) return yield* keepNote(name, begun.outcome);
          const startedAt = yield* Clock.currentTimeMillis;
          const { value, cost } = yield* work;
          const durationMs = (yield* Clock.currentTimeMillis) - startedAt;
          const outcome: EntryOutcome = { ok: true, value };
          const saved = yield* journalled(
            saving.withPermit(journal.finishStep({ name, kind: "step", outcome, durationMs, costMillicents: cost?.millicents, providerId: cost?.providerId })),
          );
          return yield* keepNote(name, saved.next === "continue" ? saved.outcome : outcome);
        }).pipe(Effect.uninterruptible),
    };
  };
};

const makeWaitHelpers = (deps: {
  readonly journal: RunJournal;
  readonly replay: ReplayCoordinator;
  readonly fibers: FiberDiagnostics.FiberDiagnostics;
  readonly over: Deferred.Deferred<Stop, JournalError>;
  readonly saving: Semaphore.Semaphore;
  readonly names: ReadonlySet<string>;
  readonly unanswered: Set<Unanswered>;
  readonly isUnderWay: () => boolean;
  readonly mistake: Attempt["mistake"];
  readonly onJournalError: (error: JournalError) => Effect.Effect<Next>;
  readonly tellEarlier: (name: string) => Effect.Effect<void, JournalError>;
  readonly answer: (entry: { readonly name: string; readonly kind: EntryKind }, work: Effect.Effect<Next, JournalError>) => Effect.Effect<EntryOutcome>;
}) => {
  const { journal, replay, fibers, over, saving, names, unanswered, isUnderWay, mistake, onJournalError, tellEarlier, answer } = deps;

  const waitIn = (here: StepUnderWay, askedWait: Wait): Effect.Effect<Option.Option<EntryOutcome>> =>
    Effect.gen(function* () {
      const asked = { ...askedWait, name: noteName(here.step, askedWait.name) };
      if (isNote(askedWait.name) || !isEntryName(asked.name)) {
        return yield* mistake(`"${askedWait.name}" cannot be a name inside the step "${here.step}": the two together have up to 118 ${ENTRY_NAME_HAS}`);
      }
      const before = replay.kept.get(asked.name);
      if (before) return Option.some(before.outcome);
      here.asking += 1;
      here.asked.closeUnsafe();
      const reply = yield* saving.withPermit(journal.askWait(asked)).pipe(
        Effect.catch((error) => Effect.map(onJournalError(error), () => undefined)),
        Effect.ensuring(Effect.sync(() => {
          here.asking -= 1;
          if (here.asking === 0) here.asked.openUnsafe();
        })),
      );
      if (reply?.state === "ready") {
        replay.keep(asked.name, asked.kind, reply.outcome);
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
      yield* Effect.yieldNow;
      while (here.asking > 0) yield* Effect.andThen(here.asked.await, Effect.yieldNow);
      return Option.none();
    });

  const checkRewind = (asked: Wait): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (asked.kind !== "review" || asked.rewindTo === undefined) return;
      yield* FiberDiagnostics.settle(fibers);
      const there = [...new Set([...replay.kept.keys(), ...names])].filter((name) => name !== asked.name && !isNote(name));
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
        const reply = yield* journal.askWait(asked, replay.leftOut().insteadOf);
        if (reply.state === "ready") {
          yield* tellEarlier(name);
          return { outcome: reply.outcome } satisfies Next;
        }
        if (reply.state === "cancelled") yield* Deferred.succeed(over, { stop: "cancelled" });
        mine.isOpen = true;
        return { blocked: { reason: "waiting", name } } satisfies Next;
      });
      if (asked.kind === "signal") replay.addSignal(name);
      if (!replay.kept.has(name)) unanswered.add(mine);
      return Effect.interruptible(Effect.raceFirst(Deferred.await(mine.told), answer(asked, saving.withPermit(ask)))).pipe(
        Effect.tap(() => Effect.sync(() => Option.map(Option.fromUndefinedOr(replay.kept.get(name)), replay.give))),
        Effect.ensuring(Effect.sync(() => unanswered.delete(mine))),
      );
    });

  const askAgain = Effect.gen(function* () {
    for (const { asked, isOpen } of isUnderWay() ? [...unanswered] : []) {
      if (!isOpen) continue;
      const { state: waitState } = yield* journal.askWait(asked);
      if (waitState !== "ready") continue;
      return yield* saving.withPermit(tellEarlier(""));
    }
  });

  const listen: Effect.Effect<never, JournalError> = pause(LISTEN_MS).pipe(
    Effect.andThen(askAgain),
    Effect.catch((error) => (error.reason === "lease_lost" ? Effect.fail(error) : Effect.void)),
    Effect.forever,
  );

  return { waitIn, wait, listen };
};

export const makeAttempt = Effect.fnUntraced(function* (
  { journal, host }: { readonly journal: RunJournal; readonly host: StepHost },
  open: OpenRun,
  scope: Scope.Scope,
): Effect.fn.Return<Attempt> {
  const fibers = yield* FiberDiagnostics.make();
  const outerSupervisor = yield* Supervisor.Supervisor;
  const over = yield* Deferred.make<Stop, JournalError>();
  const stirred = yield* Latch.make();
  const blocked = new Set<Blocked>();
  const names = new Set<string>();
  const unanswered = new Set<Unanswered>();
  const saving = yield* Semaphore.make(1);
  const asking = yield* Semaphore.make(1);
  const wrong = yield* Deferred.make<never>();

  const state: {
    underWay: number;
    broken: JournalError | undefined;
    quietSince: { readonly at: number; blockedAt: number | undefined } | undefined;
  } = { underWay: 0, broken: undefined, quietSince: undefined };

  const mistake: Attempt["mistake"] = (message) => {
    const error = new WorkflowMistake({ message });
    return Effect.andThen(Deferred.die(wrong, error), Effect.die(error));
  };

  const replay = yield* makeReplayCoordinator({
    finished: open.finished,
    stirred,
    mistake,
    onResetQuiet: () => { state.quietSince = undefined; },
  });

  const claim: Attempt["claim"] = (name) =>
    Effect.gen(function* () {
      if (yield* InsideStep) {
        return yield* mistake(`"${name}" is inside a step. Steps and waits belong in the workflow, between steps: in one, only a DurableClock and the execute of another workflow can wait`);
      }
      if (!isEntryName(name)) return yield* mistake(`"${name}" cannot be a name: use up to 120 ${ENTRY_NAME_HAS}, starting with a letter or digit`);
      if (isNote(name)) return yield* mistake(`"${name}" cannot be a name: "##" is for what a step keeps while it is under way`);
      if (names.has(name)) return yield* mistake(`Two things in this run are named "${name}". Number the ones in a loop, like "${name}-1"`);
      names.add(name);
    });

  const during = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        state.underWay += 1;
        state.quietSince = undefined;
        return Effect.provideService(Effect.forkIn(work, scope, { startImmediately: true }), Supervisor.Supervisor, outerSupervisor);
      }),
      Fiber.join,
      (fiber) =>
        Effect.andThen(
          Fiber.interrupt(fiber),
          Effect.sync(() => {
            state.underWay -= 1;
            stirred.openUnsafe();
          }),
        ),
    );

  const onJournalError = (error: JournalError): Effect.Effect<Next> => {
    if (error.reason === "lease_lost") return Effect.andThen(Deferred.fail(over, error), Effect.never);
    state.broken ??= error;
    return Effect.succeed({ blocked: { reason: "broken", error } });
  };

  const stayBlocked = (why: Blocked): Effect.Effect<EntryOutcome> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        blocked.add(why);
        stirred.openUnsafe();
      }),
      () => Effect.interruptible(Effect.never),
      () => Effect.sync(() => blocked.delete(why)),
    );

  const answer = ({ name, kind }: { readonly name: string; readonly kind: EntryKind }, work: Effect.Effect<Next, JournalError>): Effect.Effect<EntryOutcome> =>
    Effect.gen(function* () {
      const before = yield* replay.recall({ name, kind });
      if (Option.isSome(before)) return before.value;
      replay.pauseForReplay();
      yield* replay.awaitCaughtUp;
      if (state.broken) return yield* stayBlocked({ reason: "broken", error: state.broken });
      const doIt = during(Effect.catchTag(work, "JournalError", onJournalError));
      let next = yield* doIt;
      while ("until" in next) {
        yield* next.until;
        next = yield* doIt;
      }
      if ("blocked" in next) return yield* stayBlocked(next.blocked);
      if (state.broken) return yield* stayBlocked({ reason: "broken", error: state.broken });
      replay.keep(name, kind, next.outcome);
      return next.outcome;
    });

  const tellEarlier = (name: string): Effect.Effect<void, JournalError> =>
    Effect.gen(function* () {
      if (unanswered.size === 0 || state.broken) return;
      const { finished } = yield* journal.open;
      for (const earlier of finished) {
        if (earlier.name === name) return;
        const waits = [...unanswered].filter(({ asked }) => asked.name === earlier.name);
        if (waits.length === 0) continue;
        replay.keep(earlier.name, earlier.kind, earlier.outcome);
        for (const wait of waits) yield* Deferred.succeed(wait.told, earlier.outcome);
        yield* FiberDiagnostics.settle(fibers);
      }
    });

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

  const begin = (asked: Parameters<RunJournal["startStep"]>[0]): Effect.Effect<{ readonly outcome: EntryOutcome } | Begun, JournalError> =>
    Effect.flatMap(journal.startStep(asked), (reply) => {
      if (reply.next === "cancel") return Effect.andThen(Deferred.succeed(over, { stop: "cancelled" }), Effect.interruptible(Effect.never));
      return Effect.succeed(reply.next === "finished" ? { outcome: reply.outcome } : reply);
    });

  const start = ({ name, kind, needs }: Pick<NamedStep, "name" | "kind" | "needs">, work: (begun: Begun) => Effect.Effect<Next, JournalError>): Effect.Effect<Next, JournalError> =>
    Effect.flatMap(Effect.suspend(() => begin({ name, kind, needs, ...replay.leftOut() })), (begun) => ("outcome" in begun ? Effect.succeed(begun) : work(begun)));

  const journalled = <A>(call: Effect.Effect<A, JournalError>): Effect.Effect<A, StepError> =>
    Effect.catch(call, (error) => {
      if (error.reason === "lease_lost") return Effect.andThen(Deferred.fail(over, error), Effect.interruptible(Effect.never));
      state.broken ??= error;
      return new StepError({ signature: JOURNAL_UNAVAILABLE, message: error.message, retryable: true });
    });

  const notesOf = makeStepNotes({ journal, replay, saving, getBroken: () => state.broken, begin, journalled });
  const takeRoom = makeRoomTaker(host, asking);
  const stepEnv = { journal, host, open, unanswered, getBroken: () => state.broken, notesOf, stayBlocked, save };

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
                : start(named, (begun) => performStep(stepEnv, named, begun, spent)),
          ),
        ),
      );
    });

  const nameHere: Attempt["nameHere"] = (name) => Effect.map(InsideStep, (here) => (here === undefined ? name : noteName(here.step, name)));
  const { waitIn, wait, listen } = makeWaitHelpers({
    journal,
    replay,
    fibers,
    over,
    saving,
    names,
    unanswered,
    isUnderWay: () => state.underWay > 0,
    mistake,
    onJournalError,
    tellEarlier,
    answer,
  });

  const record: Attempt["record"] = (name, outcome) =>
    Effect.asVoid(answer({ name, kind: "step" }, start({ name, kind: "step", needs: [] }, () => save({ name, kind: "step", outcome, durationMs: 0 }))));

  const endWhenStuck = (idle: boolean): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      state.quietSince ??= { at: now, blockedAt: undefined };
      state.quietSince.blockedAt = idle ? (state.quietSince.blockedAt ?? now) : undefined;
      const isBlocked = now - (state.quietSince.blockedAt ?? now) >= BLOCKED_LIMIT_MS;
      if (!isBlocked && now - state.quietSince.at < PENDING_LIMIT_MS) return;
      const last = replay.lastAnsweredName();
      const where = last === undefined ? "from its start" : `after "${last}"`;
      const message = `The workflow has waited ${isBlocked ? "a minute" : "an hour"} ${where} for something that is no step and no wait. Wait with sleep, waitForSignal or humanReview, and call what is outside in a step`;
      yield* Deferred.die(wrong, new WorkflowStuck({ message }));
    });

  const nothingLeftToDo: Effect.Effect<Stop, JournalError> = Effect.gen(function* () {
    for (;;) {
      stirred.closeUnsafe();
      yield* FiberDiagnostics.settle(fibers);
      const { started, running, pending } = FiberDiagnostics.statsUnsafe(fibers);
      const idle = started > 0 && running === 0 && pending === 0;
      const next = running === 0 ? replay.nextHeld(idle) : undefined;
      if (next !== undefined) {
        if (!idle) replay.markMayLeaveOut();
        yield* replay.answerHeld(next);
        continue;
      }
      if (started > 0 && running === 0 && (yield* replay.tryCatchUp(idle))) continue;
      const stop = idle && state.underWay === 0 ? reasonToStop(state.broken, blocked) : undefined;
      if (stop) return yield* stop;
      if (started > 0 && running === 0 && state.underWay === 0 && !replay.hasHeld()) yield* endWhenStuck(idle);
      yield* Effect.raceFirst(stirred.await, pause(idle ? 1000 : 10));
    }
  });

  return {
    mistake,
    mistaken: Deferred.await(wrong),
    claim,
    step,
    wait,
    inside: Effect.map(InsideStep, (here) => here && ((asked) => waitIn(here, asked))),
    nameHere,
    signalsGivenUp: replay.signalsGivenUp,
    traced: replay.traced,
    record,
    recall: replay.recall,
    fibers,
    stopped: Effect.raceAllFirst([Deferred.await(over), nothingLeftToDo, listen]),
  };
});
