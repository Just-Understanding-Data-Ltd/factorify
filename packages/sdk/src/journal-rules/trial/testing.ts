/** What a journal is tried with: one run, what happens to it from outside, and the calls that most of the rules make. */
import { Effect, type Schema } from "effect";
import type { JournalError, RunJournal } from "../../journal";
import { type MemoryRun, memoryRun, type MemoryRunOptions, type MemoryRunStatus } from "../../memory-run";
import type { EntryOutcome, OpenRun } from "../../protocol";

/** One queued run in the journal that is tried, and what happens to it from outside. */
export interface JournalTrial {
  /** Take up the queued run. When an attempt still holds it, its worker has died. If that ended the run, the journal is refused everything. */
  readonly claim: Effect.Effect<RunJournal>;
  /** The worker that holds the run is stopped on purpose, and hands it back. */
  readonly handBack: Effect.Effect<void>;
  readonly status: Effect.Effect<MemoryRunStatus>;
  readonly passTime: (ms: number) => Effect.Effect<void>;
  /** Send a signal. False when it was refused, because it does not fit what the run waits for. */
  readonly signal: (name: string, value: Schema.Json) => Effect.Effect<boolean>;
  /** End a child run that the workflow asked for, with what it produced. */
  readonly finishChild: (name: string, value: string) => Effect.Effect<void>;
  /** Approve a review that the run was put down for, as "ann". */
  readonly approve: (review: string) => Effect.Effect<void>;
  /** Answer a review that the run was put down for by sending the run back. False when it cannot go back there. */
  readonly sendBack: (review: string, to: string, note: string) => Effect.Effect<boolean>;
  /** Run an ended run again, naming no step. */
  readonly rerun: Effect.Effect<void>;
  readonly requestCancel: Effect.Effect<void>;
  /** Finish this many more steps with this value under names of their own, however the journal can do that fast. */
  readonly fill: (run: RunJournal, count: number, value: Schema.Json) => Effect.Effect<void, JournalError>;
  /** What was recorded of entries that came instead of finished ones. */
  readonly diverged: Effect.Effect<ReturnType<MemoryRun["diverged"]>>;
  /** The signals that the run ended without having used. */
  readonly unusedSignals: Effect.Effect<ReadonlyArray<string>>;
}

/** What the run of every trial is made with. */
export const TRIAL = { workflow: { name: "trial", version: 1 }, passMark: 80, maxAttempts: 3 } as const;

/** The factory's rule for reviews, which only a person passes when it is left out. */
export type ApprovalRule = Pick<MemoryRunOptions, "approvalMode" | "autoApproveMinScore">;

/** The run in memory, as a trial. */
export const openMemoryTrial = (rule?: ApprovalRule): Effect.Effect<JournalTrial & { readonly memory: MemoryRun }> =>
  Effect.sync(() => {
    const memory = memoryRun({ ...TRIAL, input: null, ...rule });
    const answer = (name: string, value: Schema.Json) => Effect.sync(() => memory.answer(name, { ok: true, value }));
    return {
      memory,
      claim: Effect.sync(memory.claim),
      handBack: Effect.sync(memory.handBack),
      status: Effect.sync(memory.status),
      passTime: (ms) => Effect.sync(() => memory.passTime(ms)),
      signal: (name, value) => Effect.sync(() => memory.signal(name, value) === undefined),
      finishChild: answer,
      approve: (review) => answer(review, { by: "ann", automatic: false }),
      sendBack: (_, to, note) => Effect.sync(() => memory.rewind(to, note)),
      rerun: Effect.sync(memory.rerun),
      requestCancel: Effect.sync(memory.requestCancel),
      diverged: Effect.sync(memory.diverged),
      fill: (run, count, value) => Effect.forEach(Array.from({ length: count }, (_, n) => `fill-${n + 1}`), (name) => done(run, name, value), { discard: true }),
      unusedSignals: Effect.sync(memory.unusedSignals),
    };
  });

export interface JournalRule {
  readonly rule: string;
  /** `same` compares by value and ends the test when the two differ. */
  readonly check: (
    open: (rule?: ApprovalRule) => Effect.Effect<JournalTrial>,
    same: <A>(actual: A, expected: A, about?: string) => void,
  ) => Effect.Effect<void, JournalError>;
}

export const failed = (signature: string): EntryOutcome => ({ ok: false, error: { signature, message: `It is ${signature}` } });
export const ok = (value: Schema.Json = null): EntryOutcome => ({ ok: true, value });

export const start = (journal: RunJournal, name: string) => journal.startStep({ name, kind: "step" });
export const finish = (journal: RunJournal, name: string, outcome: EntryOutcome, costMillicents?: number) =>
  journal.finishStep({ name, kind: "step", outcome, durationMs: 1, costMillicents });
export const done = (journal: RunJournal, name: string, value: Schema.Json = name) => Effect.andThen(start(journal, name), finish(journal, name, ok(value)));
export const namesIn = ({ finished }: OpenRun): ReadonlyArray<string> => finished.map(({ name }) => name);
export const review = (name: string) => ({ kind: "review", name }) as const;
export const waitFor = (journal: RunJournal, ...names: ReadonlyArray<string>) => journal.leave({ reason: "waiting", names });
/** Ask for a review and put the run down for it. */
export const putDown = (journal: RunJournal, name: string) => Effect.andThen(journal.askWait(review(name)), waitFor(journal, name));
