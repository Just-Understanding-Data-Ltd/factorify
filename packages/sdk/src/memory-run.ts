/** A run and its journal kept in memory, by the same rules as the control plane's. For tests. */
import { Duration, Effect, type Schema } from "effect";
import { JournalError, type RunJournal } from "./journal";
import type { AskedAgent, EntryKind, EntryOutcome, Feedback, OpenRun, PublishedRef, Wait, WorkflowRef } from "./protocol";

export interface MemoryEntry {
  readonly name: string;
  readonly kind: EntryKind;
  /** The attempt that last worked on it. */
  attempt: number;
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
  readonly rubric?: string;
  readonly passMark?: number;
  /** How many times a step may fail for now before it fails for good. 3 by default. */
  readonly maxAttempts?: number;
}

export interface MemoryRun {
  /** Take up the run. Whoever held it before has lost its lease. */
  readonly claim: () => RunJournal;
  readonly status: () => MemoryRunStatus;
  /** What the run waits for, when its status is "waiting". */
  readonly waitingFor: () => ReadonlyArray<string>;
  /** The outcome the workflow ended with. */
  readonly outcome: () => EntryOutcome | undefined;
  readonly entries: () => ReadonlyArray<Readonly<MemoryEntry>>;
  /** Entries a rewind or a rerun set aside. */
  readonly forgotten: () => ReadonlyArray<Readonly<MemoryEntry>>;
  /** Answer a review, a signal or a child run. A signal may come before the workflow asks for it. */
  readonly answer: (name: string, outcome: EntryOutcome) => void;
  readonly passTime: (duration: Duration.Input) => void;
  readonly rewind: (to: string, note: string) => void;
  /** Queue a failed run again, without what failed. */
  readonly rerun: () => void;
  readonly requestCancel: () => void;
}

/** What crosses a wire comes back as a copy, so a test cannot pass by sharing an object. */
const copy = <A>(value: A): A => structuredClone(value);

export const memoryRun = (options: MemoryRunOptions): MemoryRun => {
  const { runId = "run-1", maxAttempts = 3 } = options;
  const entries = new Map<string, MemoryEntry>();
  const forgotten: Array<MemoryEntry> = [];
  const early = new Map<string, EntryOutcome>();
  let status: MemoryRunStatus = "queued";
  let waitingFor: ReadonlyArray<string> = [];
  let ended: EntryOutcome | undefined;
  let feedback: Feedback | undefined;
  let cancelling = false;
  let attempt = 0;
  let failures = 0;
  let seq = 0;
  let now = 0;

  const finish = (entry: MemoryEntry, outcome: EntryOutcome) => {
    entry.outcome = copy(outcome);
    entry.finishedSeq = ++seq;
    if (feedback?.step === entry.name) feedback = undefined;
  };
  const inOrder = () =>
    [...entries.values()].filter((entry) => entry.finishedSeq !== undefined).sort((a, b) => (a.finishedSeq ?? 0) - (b.finishedSeq ?? 0));
  const wake = () => {
    if (status === "waiting" && waitingFor.some((name) => entries.get(name)?.outcome)) status = "queued";
  };
  const ringTimers = () => {
    const due = [...entries.values()].filter((entry) => !entry.outcome && entry.wakeAt !== undefined && entry.wakeAt <= now);
    for (const entry of due.sort((a, b) => (a.wakeAt ?? 0) - (b.wakeAt ?? 0))) finish(entry, { ok: true, value: null });
    wake();
  };
  const forget = (which: (entry: MemoryEntry) => boolean) => {
    for (const [name, entry] of entries) {
      if (!which(entry)) continue;
      forgotten.push(entry);
      entries.delete(name);
    }
  };

  const claim = (): RunJournal => {
    attempt += 1;
    status = "running";
    const mine = attempt;
    /** Every call is refused once the run has moved on. */
    const leased = <A>(answer: () => A): Effect.Effect<A, JournalError> =>
      Effect.suspend(() =>
        status === "running" && attempt === mine
          ? Effect.succeed(copy(answer()))
          : new JournalError({ reason: "lease_lost", message: `Attempt ${mine} no longer holds the run` }),
      );
    const started = (name: string, kind: EntryKind, wait?: Wait): MemoryEntry => {
      const existing = entries.get(name);
      if (existing) {
        existing.attempt = mine;
        return existing;
      }
      const entry: MemoryEntry = {
        name,
        kind,
        attempt: mine,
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
          rubric: options.rubric,
          passMark: options.passMark ?? 80,
          finished: inOrder().flatMap(({ name, kind, outcome }) => (outcome ? [{ name, kind, outcome }] : [])),
          feedback,
        }),
      ),
      startStep: ({ name, kind }) =>
        leased(() => {
          if (cancelling) return { next: "cancel" };
          const entry = started(name, kind);
          if (entry.outcome) return { next: "finished", outcome: entry.outcome };
          return { next: "run", runSpentMillicents: [...entries.values(), ...forgotten].reduce((sum, each) => sum + each.costMillicents, 0) };
        }),
      finishStep: ({ name, kind, outcome, retryable, costMillicents, score, blockers, agents, refs }) =>
        leased(() => {
          const entry = started(name, kind);
          entry.costMillicents += costMillicents ?? 0;
          if (!entry.outcome) {
            if (!outcome.ok && retryable && failures + 1 < maxAttempts) return { next: "retry" };
            finish(entry, outcome);
            entry.score = score;
            entry.blockers = blockers;
            entry.agents = agents;
            entry.refs = refs;
          }
          return { next: "continue", outcome: entry.outcome ?? outcome };
        }),
      stopStep: ({ name, costMillicents }) =>
        leased(() => {
          const entry = entries.get(name);
          if (entry) entry.costMillicents += costMillicents;
          return { recorded: entry !== undefined };
        }),
      askWait: (wait) =>
        leased(() => {
          const entry = started(wait.name, wait.kind, wait);
          const waiting = early.get(wait.name);
          if (!entry.outcome && waiting) finish(entry, waiting);
          ringTimers();
          return entry.outcome ? { state: "ready", outcome: entry.outcome } : { state: "waiting" };
        }),
      leave: (because) =>
        leased(() => {
          if (because.reason === "retry") failures += 1;
          status = because.reason === "waiting" ? "waiting" : "queued";
          waitingFor = because.reason === "waiting" ? because.names : [];
          wake();
          return { status };
        }),
      finish: ({ outcome }) =>
        leased(() => {
          ended = copy(outcome);
          status = outcome.ok ? "completed" : "failed";
          return { status };
        }),
    };
  };

  return {
    claim,
    status: () => status,
    waitingFor: () => (status === "waiting" ? waitingFor : []),
    outcome: () => ended,
    entries: () => [...entries.values()],
    forgotten: () => forgotten,
    answer: (name, outcome) => {
      const entry = entries.get(name);
      if (!entry) early.set(name, outcome);
      else if (!entry.outcome) finish(entry, outcome);
      wake();
    },
    passTime: (duration) => {
      now += Duration.toMillis(duration);
      ringTimers();
    },
    rewind: (to, note) => {
      const target = entries.get(to);
      const finishedSeq = target?.finishedSeq;
      if (!target?.outcome || finishedSeq === undefined) return;
      feedback = { step: to, note, ...(target.outcome.ok ? { previous: target.outcome.value } : {}) };
      // What started before the step finished cannot depend on what it produced.
      forget((entry) => entry === target || entry.startedSeq > finishedSeq);
      status = "queued";
    },
    rerun: () => {
      forget((entry) => entry.outcome?.ok === false);
      failures = 0;
      status = "queued";
    },
    requestCancel: () => {
      cancelling = true;
    },
  };
};
