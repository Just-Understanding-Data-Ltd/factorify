/** A run and its journal kept in memory, by the same rules as the control plane's. For tests. */
import { isRateLimitSignature } from "@factorify/media-core";
import { Duration, Effect, Schema } from "effect";
import type { ApprovalMode } from "./factory-settings";
import { JournalError, type RunJournal } from "./journal";
import {
  type AskedAgent,
  DEFAULT_PASS_MARK,
  type EntryError,
  type EntryKind,
  type EntryOutcome,
  type FailedTry,
  type Feedback,
  firstTryOf,
  HUMAN_APPROVAL_SIGNAL,
  isNote,
  MAX_ENTRY_VALUE_CHARS,
  MAX_TIMER_MS,
  type OpenRun,
  passesByRule,
  type PublishedRef,
  type StepPart,
  type Remarks,
  stepOfEntry,
  triesUsed,
  turnedDown,
  VALUE_UNREADABLE,
  type Wait,
  whyItDoesNotFit,
  whyJournalIsFull,
  WORKER_LOST,
  type WorkflowRef,
} from "./protocol";

export interface MemoryEntry {
  readonly name: string;
  readonly kind: EntryKind;
  /** The attempt that last worked on it. */
  attempt: number;
  /** The attempt that started it. */
  readonly firstAttempt: number;
  readonly startedSeq: number;
  finishedSeq?: number;
  outcome?: EntryOutcome;
  costMillicents: number;
  score?: number | undefined;
  blockers?: number | undefined;
  /** Who the step asked, with the settings they were given. */
  agents?: ReadonlyArray<AskedAgent> | undefined;
  /** External refs published by this step. */
  refs?: ReadonlyArray<PublishedRef> | undefined;
  /** The parts of its work that the step told of. */
  parts?: ReadonlyArray<StepPart> | undefined;
  /** What a wait asked for. */
  readonly wait?: Wait;
  readonly wakeAt?: number;
}

export type MemoryRunStatus = "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled";

export interface MemoryRunOptions {
  readonly workflow: WorkflowRef;
  readonly input: Schema.Json;
  readonly runId?: string;
  readonly title?: string;
  readonly arm?: Schema.JsonObject;
  /** What the arm is called when it does not fit the workflow. */
  readonly armId?: string;
  readonly rubric?: string;
  readonly passMark?: number;
  /** The workspace that the run belongs to. None by default. */
  readonly workspaceId?: string;
  /** Who approves the work: a person by default, as in `defineFactory`. */
  readonly approvalMode?: ApprovalMode;
  /** The score a review needs to pass by itself, as in `defineFactory`. */
  readonly autoApproveMinScore?: number;
  /** How many times a step may fail for now before it fails for good. 5 by default, as in the control plane's settings. */
  readonly maxAttempts?: number;
}

export interface MemoryRun {
  /** Take up the run. Whoever held it before has lost its lease, which ends a run that is to be cancelled or has no try left. */
  readonly claim: () => RunJournal;
  /** The worker that holds the run is stopped on purpose and hands it back, which is no failed try. */
  readonly handBack: () => void;
  readonly status: () => MemoryRunStatus;
  /** What the run waits for, when its status is "waiting". */
  readonly waitingFor: () => ReadonlyArray<string>;
  /** The outcome the workflow ended with. */
  readonly outcome: () => EntryOutcome | undefined;
  readonly entries: () => ReadonlyArray<Readonly<MemoryEntry>>;
  /** Entries a rewind or a rerun set aside. */
  readonly forgotten: () => ReadonlyArray<Readonly<MemoryEntry>>;
  /** Entries that a changed workflow started although it left out something finished: the first in each attempt. */
  readonly diverged: () => ReadonlyArray<{ readonly attempt: number; readonly name: string; readonly insteadOf: string }>;
  /** Answer a review, a signal or a child run. A signal may come before the workflow asks for it. */
  readonly answer: (name: string, outcome: EntryOutcome) => void;
  /**
   * Send a signal as a person does: a review or a child run of that name does not take it. Answers with why it
   * is refused, when the run waits for it and it does not fit. One that comes early and does not fit is set aside.
   */
  readonly signal: (name: string, value: Schema.Json) => string | undefined;
  readonly passTime: (duration: Duration.Input) => void;
  /** How long it is until the next timer rings, in milliseconds. Undefined when none is set, or the run has ended. */
  readonly untilNextTimer: () => number | undefined;
  /** Send the run back as a reviewer does. False when that is nothing that has finished and still stands. */
  readonly rewind: (to: string, note: string, more?: Omit<Remarks, "note">) => boolean;
  /** Queue a failed run again, without what failed. */
  readonly rerun: () => void;
  readonly requestCancel: () => void;
  /** The signals that a run which has ended never used: nobody waited for them, or not any more. */
  readonly unusedSignals: () => ReadonlyArray<string>;
}

/** What crosses a wire comes back as a copy, so a test cannot pass by sharing an object. */
const copy = <A>(value: A): A => structuredClone(value);

/** The longest pause between two tries, by the control plane's own settings. */
const NO_ROOM_PAUSE_MS = 600_000;

const isRefusal = Schema.is(JournalError);
const refuse = (message: string) => new JournalError({ reason: "refused", message });
const isTooLarge = (outcome: EntryOutcome): boolean => JSON.stringify(outcome.ok ? outcome.value : outcome.error).length > MAX_ENTRY_VALUE_CHARS;
const bytesOf = (outcome: EntryOutcome): number => new TextEncoder().encode(JSON.stringify(outcome)).length;

const isWork = ({ kind, name }: MemoryEntry): boolean => (kind === "step" || kind === "eval") && !isNote(name);

export const memoryRun = (options: MemoryRunOptions): MemoryRun => {
  const { runId = "run-1", maxAttempts = 5, passMark = DEFAULT_PASS_MARK, approvalMode, autoApproveMinScore } = options;
  const rule = { approvalMode, autoApproveMinScore, passMark };
  const entries = new Map<string, MemoryEntry>();
  const forgotten: Array<MemoryEntry> = [];
  const diverged: Array<ReturnType<MemoryRun["diverged"]>[number]> = [];
  /** Signals that no wait has taken, oldest first. */
  const sent = new Map<string, Array<EntryOutcome>>();
  /** Why a wait does not take a signal, if it does not. */
  const misfit = ({ wait }: MemoryEntry, outcome: EntryOutcome): string | undefined =>
    outcome.ok && wait?.kind === "signal" && wait.accepts ? whyItDoesNotFit(wait.accepts, outcome.value) : undefined;
  /** The attempts and steps whose cost was counted. */
  const paid = new Set<string>();
  let status: MemoryRunStatus = "queued";
  let waitingFor: ReadonlyArray<string> = [];
  let ended: EntryOutcome | undefined;
  /** What each step was sent back with that has not finished well since, the latest one last. */
  const sentBack = new Map<string, Omit<Feedback, "previous">>();
  /** The signals the workflow had stopped waiting for when it ended. */
  let givenUp: ReadonlyArray<string> = [];
  let cancelling = false;
  let attempt = 0;
  /** The attempts that failed since the last step or verdict finished. */
  let failures: ReadonlyArray<FailedTry> = [];
  const hasTriesLeft = (failed = failures): boolean => triesUsed(failed, now).used < maxAttempts;
  let spent = 0;
  let seq = 0;
  let now = 0;
  /** What the outcomes of the entries take together. */
  let bytes = 0;

  const isFailed = (entry: MemoryEntry | undefined): boolean => entry?.outcome?.ok === false;
  /** The step that an entry stands for: the first try, where that failed and this is a later one. */
  const placeOf = (name: string): string => (isFailed(entries.get(firstTryOf(name))) ? firstTryOf(name) : name);
  /** Whether a later try of the same activity finished well. */
  const isMadeGood = ({ name }: MemoryEntry): boolean => [...entries.values()].some((other) => other.outcome?.ok && placeOf(other.name) === placeOf(name));
  const finish = (entry: MemoryEntry, outcome: EntryOutcome) => {
    entry.outcome = copy(outcome);
    bytes += bytesOf(outcome);
    entry.finishedSeq = ++seq;
    if (outcome.ok) sentBack.delete(placeOf(entry.name));
    // What a step only noted is no progress.
    if (isWork(entry)) failures = [];
  };
  const inOrder = () =>
    [...entries.values()].filter((entry) => entry.finishedSeq !== undefined).sort((a, b) => (a.finishedSeq ?? 0) - (b.finishedSeq ?? 0));
  const wake = () => {
    if (status === "waiting" && waitingFor.some((name) => entries.get(name)?.outcome)) status = "queued";
  };
  const hasEnded = () => status === "completed" || status === "failed" || status === "cancelled";
  /** The timers that have not rung, the next one first. Those of an ended run went with it. */
  const timers = () =>
    [...entries.values()].flatMap((entry) => (hasEnded() || entry.outcome || entry.wakeAt === undefined ? [] : [{ entry, inMs: entry.wakeAt - now }])).sort((a, b) => a.inMs - b.inMs);
  const ringTimers = () => {
    for (const { entry, inMs } of timers()) if (inMs <= 0) finish(entry, { ok: true, value: null });
    wake();
  };
  /** Queue the run again without these entries, nor what an ended run failed at or left unfinished. */
  const again = (which: (entry: MemoryEntry) => boolean) => {
    const failed = status === "failed" || status === "cancelled";
    const unread = status === "failed" && ended && !ended.ok && ended.error.signature === VALUE_UNREADABLE ? ended.error.step : undefined;
    // An operator gives the run its tries again. A reviewer who sends it back does not.
    const underReview = status === "waiting" && waitingFor.some((name) => entries.get(name)?.kind === "review");
    const goodAfterAll = new Set([...entries.values()].filter((entry) => isFailed(entry) && isMadeGood(entry)));
    for (const [name, entry] of entries) {
      const undone = entry.outcome ? failed && ((!entry.outcome.ok && !goodAfterAll.has(entry)) || (entry.kind === "signal" && name === unread)) : failed || status === "completed";
      if (!undone && !which(entry)) continue;
      forgotten.push(entry);
      entries.delete(name);
      if (entry.outcome) bytes -= bytesOf(entry.outcome);
    }
    ended = undefined;
    givenUp = [];
    if (!underReview) failures = [];
    cancelling = false;
    status = "queued";
  };
  const feedback = (step = [...sentBack.keys()].at(-1)): Feedback | undefined => {
    const asked = step === undefined || entries.get(step)?.outcome ? undefined : sentBack.get(placeOf(step));
    if (!asked) return undefined;
    const previous = forgotten.flatMap(({ name, outcome }) => ((name === asked.step || firstTryOf(name) === asked.step) && outcome?.ok ? [outcome.value] : [])).at(-1);
    return { ...asked, ...(previous === undefined ? {} : { previous }) };
  };
  /** The last verdict on the work, and whether a review passed it since. */
  const lastVerdict = () => {
    const good = inOrder().filter(({ outcome }) => outcome?.ok);
    const at = good.map(({ kind, score }) => kind === "eval" && score !== undefined).lastIndexOf(true);
    const { name = "", score, blockers = 0 } = good[at] ?? {};
    return score === undefined ? undefined : { name, score, blockers, approvedSince: good.slice(at).some(({ kind }) => kind === "review") };
  };

  const claim = (): RunJournal => {
    const lost = status === "running";
    if (lost && !cancelling) failures = [...failures, { at: now }];
    const isLastLost = lost && !cancelling && !hasTriesLeft();
    const underWay = isLastLost ? [...entries.values()].filter((entry) => entry.attempt === attempt && !entry.outcome && isWork(entry)) : [];
    for (const entry of underWay) {
      finish(entry, { ok: false, error: { signature: WORKER_LOST, message: `Its worker went away, and no attempt was left after ${maxAttempts}` } });
      // The attempt that was lost is a try of whatever comes next.
      failures = [{ at: now }];
    }
    if (lost && cancelling) status = "cancelled";
    else if (isLastLost && underWay.length === 0) {
      status = "failed";
      ended = { ok: false, error: { signature: "max_attempts_exceeded", message: "Its last attempt was lost with its worker" } };
    } else {
      status = "running";
      attempt += 1;
    }
    /** None when there was nothing left to take up: it is refused everything. */
    const mine = status === "running" ? attempt : 0;
    /** Every call is refused once the run has moved on. */
    const leased = <A>(answer: () => A | JournalError): Effect.Effect<A, JournalError> =>
      Effect.suspend(() => {
        if (status !== "running" || attempt !== mine) {
          return new JournalError({ reason: "lease_lost", message: `Attempt ${mine} no longer holds the run` });
        }
        const reply = answer();
        return isRefusal(reply) ? reply : Effect.succeed(copy(reply));
      });
    const failure = (step: string, { signature }: EntryError): FailedTry => ({ at: now, signature, paid: paid.has(`${mine} ${step}`) });
    /** An attempt's step costs something once, however often and in whichever way that is reported. Also after the lease was lost. */
    const pay = (name: string, millicents = 0): boolean => {
      const key = `${mine} ${name}`;
      if (millicents === 0 || paid.has(key)) return false;
      paid.add(key);
      spent += millicents;
      return true;
    };
    const started = (name: string, kind: EntryKind, insteadOf?: string, wait?: Wait): MemoryEntry | JournalError => {
      const full = whyJournalIsFull({ entries: entries.size, bytes });
      if (full !== undefined) return refuse(`The run ${full}`);
      const leftOut = insteadOf === undefined ? undefined : entries.get(insteadOf)?.finishedSeq;
      // What is tried again may end differently, and what came after its start may then not be needed.
      const mayGoAnotherWay = leftOut !== undefined && forgotten.some(({ startedSeq }) => startedSeq < leftOut);
      if (insteadOf !== undefined && leftOut !== undefined && !mayGoAnotherWay && diverged.at(-1)?.attempt !== mine) diverged.push({ attempt: mine, name, insteadOf });
      const entry: MemoryEntry = {
        name,
        kind,
        attempt: mine,
        firstAttempt: mine,
        startedSeq: ++seq,
        costMillicents: 0,
        ...(wait ? { wait: copy(wait) } : {}),
        ...(wait?.kind === "timer" ? { wakeAt: now + wait.durationMs } : {}),
      };
      entries.set(name, entry);
      return entry;
    };
    return {
      runId,
      attempt: mine,
      open: leased(
        (): OpenRun => ({
          workflow: { name: options.workflow.name, version: options.workflow.version },
          title: options.title ?? "Test run",
          input: options.input,
          arm: options.arm ?? {},
          armId: options.armId,
          rubric: options.rubric,
          passMark,
          workspaceId: options.workspaceId,
          finished: inOrder().flatMap(({ name, kind, outcome }) => (outcome ? [{ name, kind, outcome }] : [])),
          feedback: feedback(),
        }),
      ),
      startStep: ({ name, kind, insteadOf }) =>
        leased(() => {
          if (cancelling) return { next: "cancel" };
          const entry = entries.get(name) ?? started(name, kind, insteadOf);
          if (isRefusal(entry)) return entry;
          if (entry.kind !== kind) return refuse(`"${name}" is already a ${entry.kind}`);
          if (entry.outcome) return { next: "finished", outcome: entry.outcome };
          entry.attempt = mine;
          const last = forgotten.filter((each) => each.name === name).at(-1);
          const wasCutOff = last !== undefined && (!last.outcome || (!last.outcome.ok && last.outcome.error.signature === WORKER_LOST));
          const startedBefore = entry.firstAttempt !== mine || wasCutOff;
          return { next: "run", runSpentMillicents: spent, ...(startedBefore ? { startedBefore } : {}), feedback: feedback(name) };
        }),
      finishStep: ({ name, kind, outcome, retryable, costMillicents = 0, score, blockers, agents, refs, parts }) =>
        Effect.suspend(() => {
          const counts = pay(name, costMillicents);
          return leased(() => {
            const entry = entries.get(name);
            if (entry?.kind !== kind) return refuse(`Step "${name}" was not started`);
            if (counts) entry.costMillicents += costMillicents;
            if (entry.outcome) return { next: "continue", outcome: entry.outcome };
            if (isTooLarge(outcome)) return refuse(`The value of step "${name}" is too large`);
            if (!outcome.ok && retryable && hasTriesLeft([...failures, failure(name, outcome.error)])) return { next: "retry" };
            finish(entry, outcome);
            entry.attempt = mine;
            entry.score = score;
            entry.blockers = blockers;
            entry.agents = agents;
            entry.refs = refs;
            entry.parts = parts;
            return { next: "continue", outcome };
          });
        }),
      stopStep: ({ name, costMillicents }) =>
        Effect.suspend(() => {
          const recorded = pay(name, costMillicents);
          return leased(() => {
            const entry = entries.get(name);
            if (!entry) return refuse(`Step "${name}" was not started`);
            if (recorded) entry.costMillicents += costMillicents;
            return { recorded };
          });
        }),
      askWait: (wait, insteadOf) =>
        leased(() => {
          if (cancelling) return { state: "cancelled" };
          const asked = entries.get(wait.name);
          if (asked && asked.kind !== wait.kind) return refuse(`"${wait.name}" is already a ${asked.kind}`);
          if (!asked && wait.kind === "timer" && !(wait.durationMs >= 0 && wait.durationMs <= MAX_TIMER_MS)) {
            return refuse(`Timer "${wait.name}" lasts ${wait.durationMs} ms; use 0 to ${MAX_TIMER_MS}`);
          }
          if (!asked && wait.kind === "signal" && wait.name === HUMAN_APPROVAL_SIGNAL) return refuse(`"${wait.name}" is how a review is decided`);
          const entry = asked ?? started(wait.name, wait.kind, insteadOf, wait);
          if (isRefusal(entry)) return entry;
          if (!asked && wait.kind === "review" && passesByRule(rule, lastVerdict())) {
            finish(entry, { ok: true, value: { by: "system:auto_approve", note: "Approved by the factory's rule", automatic: true } });
          }
          if (wait.kind === "signal" && !entry.outcome) {
            const early = sent.get(wait.name) ?? [];
            const fits = early.findIndex((signal) => misfit(entry, signal) === undefined);
            // Those before it are set aside.
            const taken = early.splice(0, fits === -1 ? early.length : fits + 1).at(-1);
            if (fits !== -1 && taken) finish(entry, taken);
          }
          ringTimers();
          return entry.outcome ? { state: "ready", outcome: entry.outcome } : { state: "waiting" };
        }),
      leave: (because) =>
        leased(() => {
          if (because.reason === "retry") failures = [...failures, failure(because.step, because.error)];
          if (cancelling) {
            status = "cancelled";
          } else if (because.reason === "retry") {
            status = hasTriesLeft() ? "queued" : "failed";
            if (status === "failed") ended = { ok: false, error: copy(because.error) };
            // Nothing else lets the time pass here, and a run may not wait for room without end.
            else if (isRateLimitSignature(because.error.signature)) passTime(NO_ROOM_PAUSE_MS);
          } else if (because.reason === "waiting") {
            const { names } = because;
            const unknown = names.find((name) => entries.get(name)?.wait === undefined);
            if (names.length === 0 || unknown !== undefined) return refuse(`The run does not wait for "${unknown ?? ""}"`);
            status = "waiting";
            waitingFor = names;
            wake();
          } else {
            status = "queued";
          }
          return { status };
        }),
      finish: ({ outcome, signalsGivenUp = [] }) =>
        leased(() => {
          if (isTooLarge(outcome)) return refuse("The value of the run is too large");
          const down = outcome.ok ? turnedDown(rule, lastVerdict()) : undefined;
          givenUp = signalsGivenUp;
          ended = down ? { ok: false, error: down } : copy(outcome);
          status = cancelling ? "cancelled" : ended.ok ? "completed" : "failed";
          return { status };
        }),
    };
  };

  const passTime = (ms: number) => {
    now += ms;
    ringTimers();
  };
  const answer = (name: string, outcome: EntryOutcome, onlyA?: EntryKind) => {
    const entry = entries.get(name);
    if (entry && !entry.outcome && (onlyA ?? entry.kind) === entry.kind) finish(entry, outcome);
    else sent.set(name, [...(sent.get(name) ?? []), outcome]);
    wake();
  };

  return {
    claim,
    handBack: () => {
      if (status === "running") status = cancelling ? "cancelled" : "queued";
    },
    status: () => status,
    waitingFor: () => (status === "waiting" ? waitingFor : []),
    outcome: () => ended,
    entries: () => [...entries.values()],
    forgotten: () => forgotten,
    diverged: () => diverged,
    answer,
    signal: (name, value) => {
      const outcome = { ok: true, value } as const;
      const entry = entries.get(name);
      const why = entry && !entry.outcome ? misfit(entry, outcome) : undefined;
      if (why === undefined) answer(name, outcome, "signal");
      return why;
    },
    passTime: (duration) => passTime(Duration.toMillis(duration)),
    untilNextTimer: () => timers()[0]?.inMs,
    rewind: (named, note, more) => {
      const to = placeOf(named);
      const finishedSeq = entries.get(to)?.finishedSeq;
      if (finishedSeq === undefined || isNote(to)) return false;
      sentBack.delete(to);
      sentBack.set(to, { step: to, note, ...more });
      // What started before the step finished cannot depend on what it produced. What it waited for itself, it does again.
      const isItsNote = ({ name }: MemoryEntry) => isNote(name) && stepOfEntry(name) === to;
      again((entry) => entry.name === to || (isItsNote(entry) ? entry.wait !== undefined : entry.startedSeq > finishedSeq));
      return true;
    },
    rerun: () => again(() => false),
    requestCancel: () => {
      if (status === "running") cancelling = true;
      else if (status === "queued" || status === "waiting") status = "cancelled";
    },
    unusedSignals: () => {
      if (!hasEnded()) return [];
      const nobodys = [...sent].flatMap(([name, outcomes]) => (outcomes.length > 0 ? [name] : []));
      return [...new Set([...nobodys, ...givenUp.filter((name) => entries.get(name)?.outcome)])];
    },
  };
};
