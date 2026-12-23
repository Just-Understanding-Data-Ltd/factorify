/**
 * Proves the engine and a journal by random histories. A seed makes a workflow and what goes wrong while it
 * is carried out: workers that die at any moment, leases that run out under a worker that goes on, calls
 * that are lost or repeated, answers that come early, late or twice or do not fit, reviewers who send the run
 * back. It has to end as it does undisturbed, and what the checks below ask for has to hold after everything that happens.
 *
 * Time stands still but where a history lets it pass, and how long things take is counted in turns of the
 * scheduler, so a seed gives the same history each time.
 *
 * Names are never used twice, and handlers always end.
 */
import { Cause, Clock, Config, Deferred, Effect, Exit, Fiber, type Schema, Semaphore } from "effect";
import { type AttemptEnd, runWorkflow } from "../../engine";
import { JournalError, type RunJournal, type StepHost, StepError } from "../../journal";
import type { MemoryRunStatus } from "../../memory-run";
import { type EntryKind, type EntryOutcome, isNote, noteName, type Wait, WORKER_LOST } from "../../protocol";
import { StepContext } from "../../runtime";
import { testHost } from "../../testing";
import { type ApprovalRule, type JournalTrial, openMemoryTrial, TRIAL } from "../testing";
import { type Dice, digest, makeDice } from "./dice";
import { BROKEN, childValue, everyPart, type Fails, flowOf, makeProgram, type Part, print, signalValue, smaller, undoName, type Watch } from "./program";

interface SeenEntry {
  readonly name: string;
  readonly kind: EntryKind;
  readonly startedSeq: number;
  readonly finishedSeq: number | undefined;
  readonly outcome: EntryOutcome | undefined;
}
/** What the journal holds at a moment, looked at from outside. Forgotten entries are left out. */
interface Look {
  readonly status: MemoryRunStatus;
  readonly entries: ReadonlyArray<SeenEntry>;
  readonly pendingReviews: ReadonlyArray<string>;
}
interface HistoryTrial extends JournalTrial {
  readonly look: Effect.Effect<Look>;
  /** Things that come too late or that nobody waits for, all of which must be refused. Answers with those that were not. */
  readonly stray: Effect.Effect<ReadonlyArray<string>>;
  /** What is wrong with the records beside the journal: events, attempts, waits left open. */
  readonly audit: Effect.Effect<ReadonlyArray<string>>;
  /** What the ledger holds for each `<attempt> <entry>`, when there is one. */
  readonly ledger: Effect.Effect<ReadonlyMap<string, number> | undefined>;
}
export type OpenHistoryTrial = (rule: ApprovalRule) => Effect.Effect<HistoryTrial>;

// Troubles.

/** Where in a history something can go wrong. */
type Place = "call" | "work" | "room" | "queued" | "waiting" | "ended";
const TROUBLES = [
  { what: "the worker dies", places: ["call", "work"], often: 6 },
  { what: "the worker dies when the call has arrived", places: ["call"], often: 6 },
  { what: "the lease runs out and the worker goes on", places: ["call", "work"], often: 6 },
  { what: "the worker stops", places: ["call", "work"], often: 3 },
  { what: "the answer is lost and the call repeated", places: ["call"], often: 4 },
  { what: "the control plane cannot be reached", places: ["call"], often: 2 },
  { what: "the control plane cannot be reached for the answer", places: ["call"], often: 2 },
  { what: "there is no room on the worker", places: ["room"], often: 2 },
  { what: "time passes", places: ["call", "work", "queued", "waiting", "ended"], often: 3 },
  { what: "an answer comes", places: ["call", "work", "queued", "waiting"], often: 10 },
  { what: "a signal comes that does not fit", places: ["call", "work", "queued", "waiting"], often: 2 },
  { what: "something comes too late", places: ["call", "queued", "waiting", "ended"], often: 2 },
  { what: "the run is sent back", places: ["waiting"], often: 14 },
  { what: "the run is resumed", places: ["ended"], often: 5 },
  { what: "the run is cancelled", places: ["call", "work", "queued", "waiting"], often: 20 },
] as const satisfies ReadonlyArray<{ readonly what: string; readonly places: ReadonlyArray<Place>; readonly often: number }>;
type What = (typeof TROUBLES)[number]["what"];
/** These cost the run a try. */
const LOSSES: ReadonlyArray<What> = [
  "the worker dies",
  "the worker dies when the call has arrived",
  "the lease runs out and the worker goes on",
  "the control plane cannot be reached",
  "the control plane cannot be reached for the answer",
];
interface Trouble {
  readonly what: What;
  readonly places: ReadonlyArray<Place>;
  /** It happens at the first moment from this one on where it can. */
  readonly at: number;
  /** Decides the rest: which step, which signal, how long. */
  readonly pick: number;
  /** Also when the run has no try left and fails by it. */
  readonly fatal: boolean;
}
const makeTroubles = (dice: Dice, moments: number): ReadonlyArray<Trouble> => {
  /** Most histories leave out what may change how the run ends, so that the end can be compared. */
  const steady = dice.chance(0.6);
  const cancels = !steady && dice.chance(0.5);
  const bag = TROUBLES.flatMap((trouble) => {
    const { what } = trouble;
    return (what === "the run is sent back" && steady) || (what === "the run is cancelled" && !cancels) ? [] : Array.from({ length: trouble.often }, () => trouble);
  });
  const [first = TROUBLES[0], ...others] = bag;
  return Array.from({ length: 1 + dice.below(9) }, () => ({
    ...dice.pick([first, ...others]),
    at: dice.below(Math.ceil(moments * 1.3)),
    pick: dice.below(1_000_000),
    fatal: dice.chance(0.1),
  })).sort((a, b) => a.at - b.at);
};

interface History {
  readonly seed: number;
  readonly rule: ApprovalRule;
  readonly program: Part;
  readonly troubles: ReadonlyArray<Trouble>;
}

const RULES = [{}, {}, { approvalMode: "auto_approve" }, { approvalMode: "auto_approve", autoApproveMinScore: 90 }] as const satisfies ReadonlyArray<ApprovalRule>;

const printHistory = ({ seed, rule, program, troubles }: History): string =>
  [
    `seed ${seed}, approval ${JSON.stringify(rule)}`,
    print(program, "  "),
    ...troubles.map(({ what, at, pick, fatal }) => `  from moment ${at}: ${what} (${pick}${fatal ? ", even at the last try" : ""})`),
  ].join("\n");

// Carrying a history out.

interface HistoryEnd {
  /** What did not hold, in words. */
  readonly wrong: ReadonlyArray<string>;
  readonly trace: ReadonlyArray<string>;
  readonly status: MemoryRunStatus;
  readonly outcome: EntryOutcome | undefined;
  readonly moments: number;
  /** Whether what happened may not change how the run ends. */
  readonly comparable: boolean;
}

const HOUR = 3_600_000;
/** Time that passes under a claim, all in all, is less than its lease. */
const MAX_HELD_MS = 60_000;
const MAX_ROUNDS = 400;
const HANGS = "the attempt does not end";
const ENDED: ReadonlyArray<MemoryRunStatus> = ["completed", "failed", "cancelled"];
const ENDS = { ends: true } as const;

/** Whether a loop asks for this under a name that depends on the turn. */
const inLoop = (program: Part, wanted: Part): boolean => everyPart(program).some((part) => part.kind === "loop" && everyPart(part).includes(wanted));

const turns = (count: number) => Effect.forEach(Array.from({ length: count }), () => Effect.yieldNow, { discard: true });
const same = <A, B>(one: A, other: B): boolean => JSON.stringify(one) === JSON.stringify(other);

type How = "dead" | "stopped" | "overtaken";
/** One attempt, and what became of its worker. */
interface Holder {
  readonly number: number;
  /** Nothing of it reaches the journal any more. */
  dead: boolean;
  /** Set when a call may be refused because the lease is gone. */
  mayLose: boolean;
  /** A call did not arrive for good, so some of what was spent may not have been told. */
  cutOff: boolean;
  /** It was told that the run is to be cancelled, which stops everything. */
  cancelled: boolean;
  readonly undoable: Set<string>;
  readonly gone: Deferred.Deferred<How>;
}

const carryOut = (openTrial: OpenHistoryTrial, { seed, rule, program, troubles }: History): Effect.Effect<HistoryEnd> =>
  Effect.scoped(
    Effect.gen(function* () {
      const trial = yield* openTrial(rule);
      const once = yield* Semaphore.make(1);
      const trace: Array<string> = [];
      const wrong: Array<string> = [];
      const pending = [...troubles];
      let moments = 0;
      let holder: Holder | undefined;
      const holders = new Map<number, Holder>();
      let heldMs = 0;
      /** Attempts that failed or were lost since a step last finished (INV-WF-010). */
      let failures = 0;
      let waitingFor: ReadonlyArray<string> = [];
      let outcome: EntryOutcome | undefined;
      /** What each step was sent back with that has not finished well since. */
      const sentBack = new Map<string, string>();
      let notes = 0;
      let wasSentBack = false;
      let cancelling = false;
      let wasCancelled = false;
      /** A step failed for good only because its tries were used up by troubles. */
      let ranOut = false;
      /** The last try was lost with its worker, which ended the run. */
      let killed = false;
      let wasResumed = false;
      /** After both of these, a step may come to something else than what its followers were made from. */
      const tainted = () => ranOut && wasResumed;
      const asked = new Map<string, Wait>();
      /** How often each signal was sent, and how often one was taken. */
      const sent = new Map<string, number>();
      const taken = new Map<string, number>();
      const failed = new Map<string, number>();
      const behaviour = new Map<string, Fails>();
      const forgottenValues = new Map<string, Schema.Json>();
      /** The attempts that first and last started what is there, and what was forgotten before it had finished. */
      const firstStarted = new Map<string, number>();
      const lastStarted = new Map<string, number>();
      const leftUnfinished = new Set<string>();
      const decided = new Map<string, string>();
      const members = new Map<string, Set<string>>();
      /** What handlers said they spent, by attempt and entry, and what of it was told to the journal. */
      const spent = new Map<string, { millicents: number; ended: boolean }>();
      const told = new Map<string, number>();
      const toldSum = () => [...told.values()].reduce((sum, each) => sum + each, 0);

      const say = (what: string) => trace.push(`${String(moments).padStart(4)} ${what}`);
      const complain = (what: string) => {
        say(`WRONG: ${what}`);
        wrong.push(what);
      };
      const delay = (most: number, ...about: ReadonlyArray<string>) => Number.parseInt(digest(String(seed), ...about), 36) % most;

      // Looking.

      let last: Look = yield* trial.look;
      /** What must hold of every look, and of one after another when nothing was forgotten in between. */
      const compare = (before: Look, after: Look, kept: (entry: SeenEntry) => boolean, about: string) => {
        const now = new Map(after.entries.map((entry) => [entry.name, entry]));
        for (const entry of before.entries) {
          if (!entry.outcome) continue;
          const found = now.get(entry.name);
          if (kept(entry) && !same(found, entry)) complain(`${about}: "${entry.name}" was ${JSON.stringify(entry)} and is ${JSON.stringify(found)}`);
          if (!kept(entry) && same(found, entry)) complain(`${about}: "${entry.name}" should have been forgotten`);
        }
        if (new Set(after.pendingReviews).size !== after.pendingReviews.length) complain(`${about}: a review is pending twice: ${after.pendingReviews.join()}`);
        for (const { name, kind, finishedSeq } of after.entries) {
          if (kind !== "signal" || finishedSeq === undefined || before.entries.some((entry) => entry.finishedSeq === finishedSeq)) continue;
          taken.set(name, (taken.get(name) ?? 0) + 1);
          if ((taken.get(name) ?? 0) > (sent.get(name) ?? 0)) complain(`${about}: "${name}" was answered more often than it was sent`);
        }
        const ended = ENDED.includes(after.status);
        if (after.status !== "waiting" && after.pendingReviews.length > 0) complain(`${about}: ${after.pendingReviews.join()} is pending in a run that is ${after.status}`);
        if (ended && after.entries.some((entry) => !entry.outcome)) complain(`${about}: something is left open in a run that is ${after.status}`);
        if (after.status === "waiting") {
          const answered = waitingFor.find((name) => now.get(name)?.outcome);
          if (answered !== undefined) complain(`${about}: the run waits for "${answered}", which has its answer`);
        }
      };
      /** Do something to the run while nothing else does, and look at it before and after. */
      const alone = <A, E>(
        about: string,
        act: Effect.Effect<A, E>,
        check: (exit: Exit.Exit<A, E>, before: Look, after: Look) => void,
        kept: (entry: SeenEntry, before: Look) => boolean = () => true,
      ): Effect.Effect<A, E> =>
        once
          .withPermit(
            Effect.gen(function* () {
              const before = last;
              const exit = yield* Effect.exit(act);
              last = yield* trial.look;
              if (Exit.isFailure(exit) && Cause.hasDies(exit.cause)) complain(`${about}: ${Cause.pretty(exit.cause)}`);
              check(exit, before, last);
              compare(before, last, (entry) => kept(entry, before), about);
              return yield* exit;
            }),
          )
          .pipe(Effect.uninterruptible);
      const unmoved = (about: string, before: Look, after: Look) => {
        if (!same(before, after)) complain(`${about}: changed the run from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
      };
      const nothing = () => {};

      // What happens from outside.

      const passTime = (ms: number) => alone(`${ms} ms pass`, trial.passTime(ms), nothing);
      const forget = (names: ReadonlySet<string>, before: Look) => {
        for (const { name, outcome } of before.entries) {
          if (!names.has(name)) continue;
          if (outcome?.ok) forgottenValues.set(name, outcome.value);
          if (outcome) leftUnfinished.delete(name);
          else leftUnfinished.add(name);
          firstStarted.delete(name);
        }
        for (const [race, of] of members) if ([...of].some((name) => names.has(name))) decided.delete(race);
        for (const name of names) asked.delete(name);
      };
      /** Names of signals that the workflow asks for sooner or later, whatever a loop does. */
      const signals = everyPart(program).flatMap((part) => (part.kind === "signal" && !inLoop(program, part) ? [part.id] : []));
      const send = (name: string) => {
        say(`signal ${name}`);
        sent.set(name, (sent.get(name) ?? 0) + 1);
        return alone(`signal ${name}`, trial.signal(name, signalValue(name)), (exit) => {
          if (Exit.isSuccess(exit) && !exit.value) complain(`signal ${name} was refused`);
        });
      };
      /** It is refused when the run waits for it, and is of no use to a wait that comes later. */
      const sendMisfit = (pick: number) => {
        const open = [...asked.values()].flatMap(({ kind, name }) => (kind === "signal" ? [name] : []));
        const names = [...new Set([...signals, ...open])];
        const name = names[pick % Math.max(1, names.length)];
        if (name === undefined || ENDED.includes(last.status)) return Effect.void;
        say(`signal ${name} that does not fit`);
        return alone(`signal ${name} that does not fit`, trial.signal(name, { no: "text" }), (exit, before, after) => {
          const waits = before.entries.some((entry) => entry.name === name && !entry.outcome);
          if (Exit.isSuccess(exit) && exit.value === waits) complain(`signal ${name} that does not fit was ${waits ? "taken" : "refused"}`);
          unmoved(`signal ${name} that does not fit`, before, after);
        });
      };
      const endChild = (name: string) => {
        say(`child ${name} ends`);
        return alone(`child ${name} ends`, trial.finishChild(name, childValue(name)), nothing);
      };
      const answerSomething = (pick: number): Effect.Effect<void> => {
        const open = [...asked.values()].filter(({ kind, name }) => (kind === "signal" || kind === "child") && !last.entries.find((entry) => entry.name === name)?.outcome);
        const children = open.flatMap(({ kind, name }) => (kind === "child" ? [name] : []));
        const names = [...new Set([...signals, ...open.map(({ name }) => name)])];
        const name = names[pick % Math.max(1, names.length)];
        if (name === undefined || ENDED.includes(last.status)) return Effect.void;
        return children.includes(name) ? endChild(name) : send(name);
      };
      const cancel = Effect.suspend(() => {
        const { status } = last;
        if (ENDED.includes(status)) return Effect.void;
        say("cancel");
        wasCancelled = true;
        if (status === "running") cancelling = true;
        return alone("a cancel request", trial.requestCancel, (_, before, after) => {
          const expected = before.status === "running" ? "running" : "cancelled";
          if (after.status !== expected) complain(`a cancel request left the run ${after.status}`);
        });
      });
      const strays = Effect.gen(function* () {
        const taken = yield* alone("what comes too late", trial.stray, (_, before, after) => unmoved("what comes too late", before, after));
        for (const what of taken) complain(`${what} was taken`);
      });

      /** The trouble that is due and can happen here, if any. */
      const meet = (place: Place, by?: Holder): Trouble | undefined => {
        // An attempt that no longer holds the run is trouble enough.
        if (by !== undefined && (by !== holder || by.dead || by.mayLose)) return undefined;
        moments += 1;
        const found = pending.findIndex(({ what, places, at, fatal }) => {
          if (!places.includes(place) || (at > moments && place !== "ended")) return false;
          if (LOSSES.includes(what) && !fatal && failures + 1 >= TRIAL.maxAttempts) return false;
          return what !== "the run is sent back" || (last.pendingReviews.length > 0 && last.entries.some(({ name, outcome }) => outcome && !isNote(name)));
        });
        const [trouble] = found < 0 ? [] : pending.splice(found, 1);
        if (trouble) say(`${place}: ${trouble.what}`);
        return trouble;
      };
      const passSome = (pick: number) =>
        Effect.suspend(() => {
          const ms = last.status === "running" ? Math.min(MAX_HELD_MS - heldMs, 1 + (pick % 5000)) : [1, 400, 60_000, 2 * HOUR, 48 * HOUR][pick % 5] ?? 1;
          if (ms <= 0) return Effect.void;
          if (last.status === "running") heldMs += ms;
          say(`${ms} ms pass`);
          return passTime(ms);
        });
      /** What can happen beside a run whatever it is doing. */
      const beside = ({ what, pick }: Trouble): Effect.Effect<void> => {
        switch (what) {
          case "time passes":
            return passSome(pick);
          case "an answer comes":
            return answerSomething(pick);
          case "a signal comes that does not fit":
            return sendMisfit(pick);
          case "the run is cancelled":
            return cancel;
          case "something comes too late":
            return strays;
          default:
            return Effect.void;
        }
      };

      // One attempt.

      const loses = (by: Holder, how: How) => {
        if (how === "dead") by.dead = true;
        else by.mayLose = true;
        return Deferred.succeed(by.gone, how);
      };
      const lost = new JournalError({ reason: "lease_lost", message: "The worker is dead" });
      const unreachable = new JournalError({ reason: "unavailable", message: "The control plane cannot be reached" });

      const call = <A>(
        by: Holder,
        about: string,
        act: Effect.Effect<A, JournalError>,
        check: (reply: A, before: Look, after: Look) => void,
        ends?: typeof ENDS,
      ): Effect.Effect<A, JournalError> => {
        const arrive = alone(`attempt ${by.number}, ${about}`, act, (exit, before, after) => {
          const stale = by !== holder || before.status !== "running";
          if (Exit.isSuccess(exit)) {
            if (stale) complain(`${about} was taken from attempt ${by.number}, which does not hold the run`);
            check(exit.value, before, after);
            if (!ends && after.status !== before.status) complain(`${about} made the run ${after.status}`);
          } else {
            unmoved(`${about} was refused, and`, before, after);
            const error = Cause.findErrorOption(exit.cause);
            if (error._tag === "Some" && (error.value.reason !== "lease_lost" || !stale)) complain(`${about} was refused: ${error.value.message}`);
          }
        });
        return Effect.gen(function* () {
          if (by.dead) return yield* lost;
          yield* turns(delay(3, "there", about, String(by.number)));
          const trouble = meet("call", by);
          say(`#${by.number} ${about}`);
          switch (trouble?.what) {
            case "the worker dies":
              yield* loses(by, "dead");
              return yield* lost;
            case "the worker dies when the call has arrived":
              yield* Effect.exit(arrive);
              yield* loses(by, "dead");
              return yield* lost;
            case "the control plane cannot be reached":
              by.cutOff = true;
              return yield* unreachable;
            case "the control plane cannot be reached for the answer":
              by.cutOff = true;
              yield* Effect.exit(arrive);
              return yield* unreachable;
            case "the answer is lost and the call repeated":
              yield* Effect.exit(arrive);
              if (ends) by.mayLose = true;
              return yield* arrive;
            case "the lease runs out and the worker goes on":
              yield* loses(by, "overtaken");
              yield* turns(trouble.pick % 200);
              break;
            case "the worker stops":
              yield* loses(by, "stopped");
              break;
            default:
              if (trouble) yield* beside(trouble);
          }
          if (by.dead) return yield* lost;
          const reply = yield* arrive;
          yield* turns(delay(3, "back", about, String(by.number)));
          return reply;
        });
      };

      const tell = (by: Holder, name: string, millicents = 0) => {
        const key = `${by.number} ${name}`;
        if (millicents !== 0 && !told.has(key)) told.set(key, millicents);
      };
      const journalOf = (by: Holder, journal: RunJournal): RunJournal => ({
        runId: journal.runId,
        attempt: journal.attempt,
        open: call(by, "open", journal.open, ({ finished }, before) => {
          const expected = before.entries.filter(({ outcome }) => outcome).sort((a, b) => (a.finishedSeq ?? 0) - (b.finishedSeq ?? 0));
          if (!same(finished, expected.map(({ name, kind, outcome }) => ({ name, kind, outcome })))) complain(`open answers with ${JSON.stringify(finished)}`);
        }),
        startStep: (entry) =>
          call(by, `start ${entry.name}`, journal.startStep(entry), (reply, before, after) => {
            const earlier = before.entries.find(({ name }) => name === entry.name)?.outcome;
            const expected = cancelling ? "cancel" : earlier ? "finished" : "run";
            if (reply.next === "cancel") by.cancelled = true;
            if (reply.next !== expected) complain(`start ${entry.name} answers ${reply.next}, not ${expected}`);
            if (reply.next === "finished" && !same(reply.outcome, earlier)) complain(`start ${entry.name} answers ${JSON.stringify(reply.outcome)}`);
            if (reply.next === "run" && reply.runSpentMillicents !== toldSum()) complain(`the run has spent ${reply.runSpentMillicents}, not ${toldSum()}`);
            if (reply.next === "run" && !after.entries.some(({ name }) => name === entry.name)) complain(`${entry.name} was not started`);
            if (reply.next !== "run") return;
            lastStarted.set(entry.name, by.number);
            const first = firstStarted.get(entry.name) ?? by.number;
            firstStarted.set(entry.name, first);
            const startedBefore = first !== by.number || leftUnfinished.has(entry.name);
            if ((reply.startedBefore ?? false) !== startedBefore) complain(`start ${entry.name} says ${startedBefore ? "nothing of an earlier start" : "that it was started before"}`);
          }),
        finishStep: (entry) =>
          Effect.suspend(() => {
            const { name, outcome: given } = entry;
            const arrives = Effect.suspend(() => {
              tell(by, name, entry.costMillicents);
              return journal.finishStep(entry);
            });
            return call(by, `finish ${name} ${JSON.stringify(given)}`, arrives, (reply, before, after) => {
              const earlier = before.entries.find((each) => each.name === name)?.outcome;
              const now = after.entries.find((each) => each.name === name)?.outcome;
              const retry = !earlier && !given.ok && entry.retryable === true && failures + 1 < TRIAL.maxAttempts;
              if ((reply.next === "retry") !== retry) complain(`finish ${name} answers ${reply.next} after ${failures} failures`);
              if (reply.next === "retry") return now ? complain(`${name} was saved though it is tried again`) : undefined;
              if (!same(reply.outcome, earlier ?? given) || !same(now, reply.outcome)) complain(`finish ${name} answers ${JSON.stringify(reply.outcome)} and saved ${JSON.stringify(now)}`);
              if (earlier) return;
              if (!given.ok && entry.retryable === true && behaviour.get(name) !== "always") ranOut = true;
              if (!isNote(name)) failures = 0;
              if (given.ok) sentBack.delete(name);
            });
          }),
        stopStep: (entry) =>
          Effect.suspend(() => {
            if (by.dead) return Effect.fail(lost);
            say(`#${by.number} stop ${entry.name}`);
            tell(by, entry.name, entry.costMillicents);
            return alone(`stop ${entry.name}`, journal.stopStep(entry), (exit, before, after) => {
              if (Exit.isFailure(exit)) unmoved(`stop ${entry.name}`, before, after);
            });
          }),
        askWait: (wait, insteadOf) =>
          Effect.suspend(() => {
            const arrives = Effect.tap(journal.askWait(wait, insteadOf), ({ state }) => Effect.sync(() => state !== "cancelled" && asked.set(wait.name, wait)));
            return call(by, `ask ${wait.name}`, arrives, (reply, before, after) => {
              if (cancelling || reply.state === "cancelled") {
                by.cancelled = true;
                if (reply.state !== "cancelled" || !cancelling) complain(`ask ${wait.name} answers ${reply.state} in a run that is ${cancelling ? "" : "not "}to be cancelled`);
                return unmoved(`ask ${wait.name}`, before, after);
              }
              const now = after.entries.find(({ name }) => name === wait.name);
              if (!now) complain(`${wait.name} was not asked for`);
              if (!same(reply.state === "ready" ? reply.outcome : undefined, now?.outcome)) complain(`ask ${wait.name} answers ${JSON.stringify(reply)}, and the journal has ${JSON.stringify(now)}`);
            });
          }),
        leave: (because) =>
          Effect.suspend(() => {
            const arrives = Effect.suspend(() => {
              if (because.reason === "waiting" && by === holder) waitingFor = because.names;
              return journal.leave(because);
            });
            const about = `leave ${because.reason === "waiting" ? `waiting for ${because.names.join()}` : `${because.reason} ${because.step}`}`;
            return call(
              by,
              about,
              arrives,
              (_, before, after) => {
                if (because.reason === "retry") failures += 1;
                const answered = because.reason === "waiting" && because.names.some((name) => after.entries.find((entry) => entry.name === name)?.outcome);
                const expected = cancelling ? "cancelled" : because.reason === "retry" && failures >= TRIAL.maxAttempts ? "failed" : because.reason === "waiting" && !answered ? "waiting" : "queued";
                if (after.status !== expected) complain(`${about} made the run ${after.status}, not ${expected}`);
                const reviews = because.reason === "waiting" && after.status === "waiting" ? because.names.filter((name) => asked.get(name)?.kind === "review") : [];
                if (!same([...reviews].sort(), [...after.pendingReviews].sort())) complain(`${about}: pending are ${after.pendingReviews.join()}`);
                if (before.status === "running" && after.status !== "running") cancelling = false;
              },
              ENDS,
            );
          }),
        finish: (result) =>
          call(
            by,
            `finish the run ${JSON.stringify(result.outcome)}`,
            journal.finish(result),
            (_, __, after) => {
              outcome = result.outcome;
              const wasCancel = cancelling;
              cancelling = false;
              if (!ENDED.includes(after.status) || (after.status === "cancelled") !== wasCancel) complain(`finish made the run ${after.status}`);
              const finished = (name: string) => after.entries.some((entry) => entry.name === name && entry.outcome);
              for (const name of by.undoable) {
                if (!result.outcome.ok && !wasCancel && !finished(undoName(name))) complain(`${name} was not undone though the workflow failed`);
                if (result.outcome.ok && !tainted() && finished(undoName(name))) complain(`${name} was undone though the workflow did not fail`);
              }
            },
            ENDS,
          ),
      });

      const costOf = (by: Holder, name: string, millicents: number) => {
        const key = `${by.number} ${name}`;
        const sum = spent.get(key) ?? { millicents: 0, ended: false };
        sum.millicents += millicents;
        spent.set(key, sum);
      };
      /** A moment inside a handler. */
      const during = (by: Holder): Effect.Effect<void> =>
        Effect.suspend((): Effect.Effect<void> => {
          if (by.dead) return Effect.never;
          const trouble = meet("work", by);
          if (!trouble) return Effect.void;
          switch (trouble.what) {
            case "the worker dies":
              return Effect.andThen(loses(by, "dead"), Effect.never);
            case "the worker stops":
              return Effect.andThen(loses(by, "stopped"), turns(trouble.pick % 5));
            case "the lease runs out and the worker goes on":
              return Effect.andThen(loses(by, "overtaken"), turns(trouble.pick % 200));
            default:
              return beside(trouble);
          }
        });
      const watchOf = (by: Holder): Watch => ({
        work: ({ name, fails, given, within }) =>
          Effect.gen(function* () {
            const { addCost, feedback, attempt } = yield* StepContext;
            behaviour.set(name, fails);
            if (by.dead) return yield* Effect.never;
            say(`#${by.number} works on ${name}`);
            const entry = last.entries.find((each) => each.name === name);
            if (by === holder && !by.mayLose) {
              if (entry?.outcome) complain(`${name} runs again though it had finished`);
              const beaten = within.find((place) => {
                const [race = "", branch] = place.split(":");
                return decided.has(race) && decided.get(race) !== branch;
              });
              if (beaten !== undefined) complain(`${name} runs though its race ${beaten} was lost`);
              const note = sentBack.get(name);
              const expected = note === undefined ? undefined : { step: name, note, ...(forgottenValues.has(name) ? { previous: forgottenValues.get(name) } : {}) };
              if (!same(feedback, expected)) complain(`${name} was given ${JSON.stringify(feedback)}, not ${JSON.stringify(expected)}`);
            }
            if (attempt !== by.number) complain(`${name} is told that this is attempt ${attempt}`);
            const pay = (millicents: number) => Effect.andThen(Effect.sync(() => costOf(by, name, millicents)), addCost({ millicents }));
            yield* pay(1 + delay(20, "first", name));
            yield* during(by);
            yield* turns(delay(6, "takes", name));
            yield* during(by);
            yield* pay(1 + delay(20, "second", name));
            const before = failed.get(name) ?? 0;
            const again = fails === "always" || (typeof fails === "number" && before < fails);
            const sum = spent.get(`${by.number} ${name}`);
            if (sum) sum.ended = true;
            if (fails === "broken") return yield* new StepError(BROKEN);
            if (!again) return digest(name, given, feedback?.note ?? "");
            failed.set(name, before + 1);
            return yield* new StepError({ ...BROKEN, retryable: true });
          }),
        answered: (name, given, madeFrom) => {
          if (by === holder && !by.dead && given !== madeFrom && !tainted()) complain(`${name} answers with what it made from ${madeFrom}, and was given ${given}`);
        },
        enters: (name, within) => {
          for (const place of within) {
            const [race = ""] = place.split(":");
            members.set(race, (members.get(race) ?? new Set()).add(name));
          }
        },
        decided: (race, winner) => {
          if (by.dead || by !== holder) return;
          const before = decided.get(race);
          if (before !== undefined && before !== winner) complain(`${race} was won by branch ${before}, and by ${winner} when it was replayed`);
          decided.set(race, winner);
        },
        undoable: (name) => {
          by.undoable.add(name);
        },
      });
      const hostOf = (by: Holder): StepHost => {
        const machine = testHost();
        return {
          takeRoom: (_, { wait }) => Effect.sync(() => (!wait && meet("room", by) ? "elsewhere" : "taken")),
          tools: (named) =>
            Effect.map(machine.tools(named), (tools) => ({
              ...tools,
              // The paid job of `generate`: it is started once, and collected after a crash.
              runCommand: () =>
                Effect.gen(function* () {
                  const millicents = 100 + delay(50, "job", named.name);
                  const job = Effect.gen(function* () {
                    say(`#${by.number} pays for ${named.name}`);
                    if (last.entries.some(({ name, outcome }) => name === noteName(named.name, "job") && outcome) && !by.mayLose) complain(`${named.name} pays again for its job`);
                    costOf(by, noteName(named.name, "job"), millicents);
                    yield* turns(delay(4, "pays", named.name));
                    const sum = spent.get(`${by.number} ${noteName(named.name, "job")}`);
                    if (sum) sum.ended = true;
                    return { value: named.name, cost: { millicents } };
                  });
                  yield* named.notes.once("job", job);
                  yield* during(by);
                  return named.name;
                }),
            })),
        };
      };

      const zombies: Array<Fiber.Fiber<AttemptEnd, JournalError>> = [];
      const handBack = Effect.suspend(() => {
        say("the worker hands the run back");
        return alone("the worker hands the run back", trial.handBack, (_, __, after) => {
          const expected = cancelling ? "cancelled" : "queued";
          if (after.status !== expected) complain(`the run was handed back and is ${after.status}, not ${expected}`);
          cancelling = false;
        });
      });
      const attemptOnce = Effect.gen(function* () {
        const claim = Effect.suspend(() => (last.status === "running" || last.status === "queued" ? Effect.asSome(trial.claim) : Effect.succeedNone));
        const claimed = yield* alone("a claim", claim, (exit, before, after) => {
          // The attempt that was overtaken got to its end first.
          if (Exit.isSuccess(exit) && exit.value._tag === "None") return;
          if (before.status === "running") failures += 1;
          const isLast = before.status === "running" && !cancelling && failures >= TRIAL.maxAttempts;
          // The workflow is given the failure of what the last worker was at.
          const under = before.entries.filter(({ name, kind, outcome }) => isLast && !outcome && !isNote(name) && (kind === "step" || kind === "eval") && lastStarted.get(name) === holder?.number);
          const expected = before.status === "queued" ? "running" : cancelling ? "cancelled" : isLast && under.length === 0 ? "failed" : "running";
          if (after.status !== expected) complain(`a claim after ${failures} failures made the run ${after.status}, not ${expected}`);
          for (const { name } of under) {
            const now = after.entries.find((entry) => entry.name === name)?.outcome;
            if (now?.ok !== false || now.error.signature !== WORKER_LOST) complain(`the worker at ${name} was the last, and ${name} is ${JSON.stringify(now)}`);
          }
          if (under.length > 0) {
            failures = 1;
            ranOut = true;
          }
          if (after.status === "running") return;
          say(`the run is ${after.status}`);
          killed = after.status === "failed";
          cancelling = false;
          outcome = undefined;
        });
        heldMs = 0;
        if (claimed._tag === "None" || last.status !== "running") return;
        const journal = claimed.value;
        const by: Holder = { number: journal.attempt, dead: false, mayLose: false, cutOff: false, cancelled: false, undoable: new Set(), gone: yield* Deferred.make<How>() };
        holder = by;
        holders.set(by.number, by);
        say(`attempt ${by.number}`);
        const flow = flowOf(TRIAL.workflow, program, watchOf(by));
        // In no scope, which would wait for ever for one that does not end.
        const fiber = yield* Effect.forkDetach(runWorkflow(flow, { journal: journalOf(by, journal), host: hostOf(by) }));
        const end = yield* Effect.raceFirst(ends(Fiber.await(fiber)), Deferred.await(by.gone));
        if (end === "overtaken") zombies.push(fiber);
        else if (typeof end === "string") {
          yield* ends(Fiber.interrupt(fiber));
          if (end === "stopped" && last.status === "running") yield* handBack;
        } else if (end) checkExit(by, end);
      });
      /** An engine that hangs is a failure like any other. */
      const ends = <A>(awaited: Effect.Effect<A>): Effect.Effect<A | undefined> =>
        Effect.timeoutOrElse(awaited, { duration: "20 seconds", orElse: () => Effect.as(Effect.sync(() => complain(HANGS)), undefined) });
      const checkExit = (by: Holder, exit: Exit.Exit<AttemptEnd, JournalError>) => {
        if (Exit.isSuccess(exit)) return;
        const error = Cause.findErrorOption(exit.cause);
        if (error._tag === "None") {
          if (!Cause.hasInterruptsOnly(exit.cause)) complain(`the attempt broke: ${Cause.pretty(exit.cause)}`);
        } else if (!(error.value.reason === "unavailable" && by.cutOff) && !(error.value.reason === "lease_lost" && (by.mayLose || by.dead))) {
          complain(`the attempt ended with ${error.value.reason}: ${error.value.message}`);
        }
      };

      // Between attempts.

      const goBack = (pick: number) => {
        const { pendingReviews, entries } = last;
        const places = entries.filter(({ name, outcome }) => outcome && !isNote(name));
        const review = pendingReviews[pick % pendingReviews.length];
        const to = places[Math.floor(pick / 7) % places.length];
        if (review === undefined || to === undefined) return Effect.void;
        notes += 1;
        const note = `note ${notes}`;
        say(`${review} sends the run back to ${to.name}`);
        const again = (entry: SeenEntry) => entry.name === to.name || entry.startedSeq > (to.finishedSeq ?? 0);
        const before = last;
        return Effect.tap(
          alone(
            `sent back to ${to.name}`,
            trial.sendBack(review, to.name, note),
            (_, __, after) => {
              if (after.status !== "queued") complain(`the run was sent back and is ${after.status}`);
            },
            (entry) => !again(entry),
          ),
          () =>
            Effect.sync(() => {
              wasSentBack = true;
              forget(new Set(before.entries.filter(again).map(({ name }) => name)), before);
              sentBack.set(to.name, note);
            }),
        );
      };
      const resume = Effect.suspend(() => {
        const before = last;
        const failedBefore = before.status !== "completed";
        const again = (entry: SeenEntry) => failedBefore && entry.outcome?.ok === false;
        say("resumed");
        return Effect.tap(
          alone(
            "resumed",
            trial.rerun,
            (_, __, after) => {
              if (after.status !== "queued") complain(`the run was resumed and is ${after.status}`);
            },
            (entry) => !again(entry),
          ),
          () =>
            Effect.sync(() => {
              forget(new Set(before.entries.filter((entry) => again(entry) || !entry.outcome).map(({ name }) => name)), before);
              failures = 0;
              cancelling = false;
              wasCancelled = false;
              outcome = undefined;
              killed = false;
              wasResumed = true;
              for (const name of asked.keys()) if (!before.entries.some((entry) => entry.name === name)) asked.delete(name);
            }),
        );
      });
      const giveWhatIsAsked = Effect.suspend(() => {
        const open = waitingFor.filter((name) => !last.entries.find((entry) => entry.name === name)?.outcome);
        const name = open[delay(97, "gives", String(moments)) % Math.max(1, open.length)];
        const wait = name === undefined ? undefined : asked.get(name);
        if (name === undefined || wait === undefined) return Effect.sync(() => complain(`the run waits for ${waitingFor.join()}, and nobody asked for that`));
        switch (wait.kind) {
          case "review":
            say(`${name} is approved`);
            return alone(`${name} is approved`, trial.approve(name), nothing);
          case "signal":
            return send(name);
          case "child":
            return endChild(name);
          case "timer":
            say(`${wait.durationMs} ms pass for ${name}`);
            return passTime(wait.durationMs);
        }
      });

      for (let round = 0; wrong.length === 0; round += 1) {
        if (round > MAX_ROUNDS) {
          complain(`the run does not end: it is ${last.status}`);
          break;
        }
        const { status } = last;
        if (ENDED.includes(status)) {
          // Whoever still works for it is refused, and it stays as it is.
          for (const zombie of zombies.splice(0)) yield* ends(Fiber.await(zombie));
          for (const problem of yield* trial.audit) complain(problem);
          const trouble = meet("ended");
          if (!trouble) break;
          if (trouble.what === "the run is resumed") yield* resume;
          else {
            const before = last;
            yield* beside(trouble);
            unmoved(trouble.what, before, last);
          }
          continue;
        }
        if (status === "waiting") {
          const trouble = meet("waiting");
          if (trouble?.what === "the run is sent back") yield* goBack(trouble.pick);
          else yield* trouble ? beside(trouble) : giveWhatIsAsked;
          continue;
        }
        const trouble = status === "queued" ? meet("queued") : undefined;
        yield* trouble ? beside(trouble) : attemptOnce;
      }

      // What was spent.

      for (const zombie of zombies) yield* ends(Fiber.await(zombie));
      // The workflow never changes, so no run may be said to have gone another way than before.
      for (const { name, insteadOf } of yield* trial.diverged) complain(`"${name}" is said to have come instead of "${insteadOf}"`);
      const ledger = yield* trial.ledger;
      if (ledger && !same([...ledger].sort(), [...told].sort())) complain(`the ledger has ${JSON.stringify([...ledger])}, and it was told ${JSON.stringify([...told])}`);
      for (const [key, { millicents, ended }] of spent) {
        const by = holders.get(Number(key.split(" ")[0]));
        const reported = told.get(key);
        // A worker keeps a ledger of its own for what is lost with a call, or with a result that nobody waits for any more.
        if (reported === undefined && (by === undefined || by.dead || by.cutOff || ((by.mayLose || by.cancelled) && ended))) continue;
        if (reported !== millicents) complain(`attempt ${key} cost ${millicents}, and ${reported ?? "nothing"} was reported`);
      }
      return {
        wrong,
        trace,
        status: last.status,
        outcome,
        moments,
        comparable: !wasSentBack && !wasCancelled && !ranOut && !killed,
      };
    }),
  );

// Searching.

/** The journal in memory, open to be looked at. */
export const openMemoryHistory: OpenHistoryTrial = (rule) =>
  Effect.map(openMemoryTrial(rule), ({ memory, ...trial }) => ({
    ...trial,
    look: Effect.sync(() => {
      const status = memory.status();
      const waits = memory.waitingFor();
      const entries = memory.entries().map(({ name, kind, startedSeq, finishedSeq, outcome }) => ({ name, kind, startedSeq, finishedSeq, outcome }));
      return {
        status,
        // It drops what an ended run left unfinished when the run is resumed.
        entries: ENDED.includes(status) ? entries.filter(({ outcome }) => outcome) : entries,
        pendingReviews: entries.flatMap(({ name, kind, outcome }) => (kind === "review" && !outcome && waits.includes(name) ? [name] : [])),
      };
    }),
    stray: Effect.succeed([]),
    audit: Effect.succeed([]),
    ledger: Effect.undefined,
  }));

/** A history with how it ends undisturbed. */
interface Prepared extends History {
  readonly calm: HistoryEnd;
}
const prepare = (history: History): Effect.Effect<Prepared> =>
  Effect.map(carryOut(openMemoryHistory, { ...history, troubles: [] }), (calm) => ({ ...history, calm }));

/** What is wrong with a history: what did not hold on the way, or an end that is not the undisturbed one. */
const judge = (open: OpenHistoryTrial, { calm, ...history }: Prepared) =>
  Effect.gen(function* () {
    const end = yield* carryOut(open, history);
    const compared = calm.comparable && end.comparable;
    const ends = ({ status, outcome }: HistoryEnd) => ({ status, outcome });
    const wrong = [
      ...calm.wrong.map((what) => `undisturbed: ${what}`),
      ...end.wrong,
      ...(compared && end.wrong.length === 0 && !same(ends(end), ends(calm)) ? [`it ended as ${JSON.stringify(ends(end))}, and undisturbed as ${JSON.stringify(ends(calm))}`] : []),
    ];
    return { wrong, compared, end };
  });

const makeHistory = (seed: number): Effect.Effect<Prepared> => {
  const dice = makeDice(seed);
  const history = prepare({ seed, rule: dice.pick(RULES), program: makeProgram(dice), troubles: [] });
  return Effect.map(history, (made) => ({ ...made, troubles: makeTroubles(dice, made.calm.moments) }));
};

/** Leave out one thing at a time for as long as it still goes wrong, and for a minute at most. */
const shorten = (open: OpenHistoryTrial, history: Prepared): Effect.Effect<Prepared> =>
  Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + 60_000;
    let least = history;
    while (true) {
      const shorter = [
        ...least.troubles.map((gone) => Effect.succeed({ ...least, troubles: least.troubles.filter((each) => each !== gone) })),
        ...smaller(least.program).map((program) => prepare({ ...least, program })),
      ];
      let found: Prepared | undefined;
      for (const make of shorter) {
        if ((yield* Clock.currentTimeMillis) > until) return least;
        const each = yield* make;
        if ((yield* judge(open, each)).wrong.length === 0) continue;
        found = each;
        break;
      }
      if (!found) return least;
      least = found;
    }
  });

/** How failures that are alike are told apart from others: by their words, without names and numbers. */
const kindOf = (wrong: ReadonlyArray<string>) => (wrong[0] ?? "").replaceAll(/\{.*\}|"[^"]*"|\b[a-z]?\d+[\w.#-]*/g, "_");

const wholeFromEnv = (name: string, otherwise: number) => Effect.orDie(Config.withDefault(Config.Int(name), otherwise));

/**
 * Try this many seeds from 1 on, unless `HISTORIES` and `FIRST_SEED` in the environment say otherwise. Answers
 * with one shortened history for each kind of failure, ready to print, and with nothing when all is well.
 * `file` is the test that asks.
 */
export const searchHistories = (open: OpenHistoryTrial, normally: number, file: string) =>
  Effect.gen(function* () {
    const first = yield* wholeFromEnv("FIRST_SEED", 1);
    const count = yield* wholeFromEnv("HISTORIES", normally);
    const failures = new Map<string, string>();
    let compared = 0;
    for (let seed = first; seed < first + count; seed += 1) {
      const history = yield* makeHistory(seed);
      const result = yield* judge(open, history);
      if (result.compared) compared += 1;
      const kind = kindOf(result.wrong);
      if (result.wrong.length === 0 || failures.has(kind) || failures.size >= 20) continue;
      const least = yield* shorten(open, history);
      const { wrong, end } = yield* judge(open, least);
      failures.set(kind, [...wrong, "", printHistory(least), ...end.trace, `Repeat it: FIRST_SEED=${seed} HISTORIES=1 pnpm exec vitest run ${file}`].join("\n"));
      // Every other one that hangs would take its time as well.
      if (result.wrong.some((each) => each.includes(HANGS))) break;
    }
    // With too few ends to compare, a search proves little.
    if (failures.size === 0 && count >= 50 && compared < count / 2) failures.set("compared", `Only ${compared} of ${count} histories have an end to compare`);
    return [...failures.values()].join("\n\n");
  });
