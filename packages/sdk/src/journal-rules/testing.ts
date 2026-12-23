/**
 * The rules a run's journal keeps, as cases to try on every journal there is: the one in memory that tests
 * of workflows use, and the control plane's. An author can only trust a test when both answer the same.
 */
import { Deferred, Effect, Schema } from "effect";
import { runWorkflow } from "../engine";
import { type JournalError, type RunJournal, StepError } from "../journal";
import { type MemoryRun, memoryRun, type MemoryRunOptions, type MemoryRunStatus } from "../memory-run";
import { acceptedBy, type EntryOutcome, MAX_ENTRY_VALUE_CHARS, MAX_LIVE_ENTRIES, MAX_TIMER_MS, noteName, type OpenRun, VALUE_UNREADABLE } from "../protocol";
import { judge, step } from "../step";
import { testHost } from "../testing";
import { humanReview } from "../wait";
import { type AnyWorkflow, workflow } from "../workflow";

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
  /** Finish this many more steps under names of their own, however the journal can do that fast. */
  readonly fill: (run: RunJournal, count: number) => Effect.Effect<void, JournalError>;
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
      fill: (run, count) => Effect.forEach(Array.from({ length: count }, (_, n) => `fill-${n + 1}`), (name) => done(run, name), { discard: true }),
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

const ok = (value: Schema.Json = null): EntryOutcome => ({ ok: true, value });
const failed = (signature: string): EntryOutcome => ({ ok: false, error: { signature, message: `It is ${signature}` } });
const busy = { signature: "busy", message: "It is busy" };
const review = (name: string) => ({ kind: "review", name }) as const;
const signal = (name: string) => ({ kind: "signal", name }) as const;
const timer = (name: string, durationMs: number) => ({ kind: "timer", name, durationMs }) as const;

const start = (journal: RunJournal, name: string) => journal.startStep({ name, kind: "step" });
const finish = (journal: RunJournal, name: string, outcome: EntryOutcome, costMillicents?: number) =>
  journal.finishStep({ name, kind: "step", outcome, durationMs: 1, costMillicents });
const done = (journal: RunJournal, name: string, value: Schema.Json = name) => Effect.andThen(start(journal, name), finish(journal, name, ok(value)));
const judged = (journal: RunJournal, name: string, score: number, blockers = 0) =>
  Effect.andThen(
    journal.startStep({ name, kind: "eval" }),
    journal.finishStep({ name, kind: "eval", outcome: ok({ score }), durationMs: 1, score, blockers }),
  );
const waitFor = (journal: RunJournal, ...names: ReadonlyArray<string>) => journal.leave({ reason: "waiting", names });
/** Ask for a review and put the run down for it. */
const putDown = (journal: RunJournal, name: string) => Effect.andThen(journal.askWait(review(name)), waitFor(journal, name));
/** Fail a step for now, and leave the run when it is to be tried again. Answers with what the journal said. */
const failForNow = (journal: RunJournal, name: string, error = busy, costMillicents?: number) =>
  Effect.gen(function* () {
    yield* start(journal, name);
    const { next } = yield* journal.finishStep({ name, kind: "step", outcome: { ok: false, error }, retryable: true, durationMs: 1, costMillicents });
    if (next === "retry") yield* journal.leave({ reason: "retry", step: name, error });
    return next;
  });
/** Why the journal refused a call, or "accepted". */
const refusal = <A>(call: Effect.Effect<A, JournalError>): Effect.Effect<string> =>
  Effect.match(call, { onFailure: ({ reason }) => reason, onSuccess: () => "accepted" });
const isAutomatic = Schema.is(
  Schema.Struct({ outcome: Schema.Struct({ value: Schema.Struct({ by: Schema.Literal("system:auto_approve"), note: Schema.String, automatic: Schema.Literal(true) }) }) }),
);
const namesIn = ({ finished }: OpenRun): ReadonlyArray<string> => finished.map(({ name }) => name);

/** Makes the nth call of a journal its worker's last, either just before it reaches the journal or just after. */
const dyingAt = (at: number, reached: boolean, death: Deferred.Deferred<void>) => {
  let calls = 0;
  const maybe = <A>(call: Effect.Effect<A, JournalError>): Effect.Effect<A, JournalError> =>
    Effect.suspend(() => {
      calls += 1;
      if (calls !== at) return calls > at ? Effect.never : call;
      const end = Effect.andThen(Deferred.succeed(death, undefined), Effect.never);
      return reached ? Effect.andThen(call, end) : end;
    });
  return {
    calls: () => calls,
    wrap: (journal: RunJournal): RunJournal => ({
      runId: journal.runId,
      attempt: journal.attempt,
      open: maybe(journal.open),
      startStep: (entry) => maybe(journal.startStep(entry)),
      finishStep: (entry) => maybe(journal.finishStep(entry)),
      stopStep: (entry) => maybe(journal.stopStep(entry)),
      askWait: (...asked) => maybe(journal.askWait(...asked)),
      leave: (because) => maybe(journal.leave(because)),
      finish: (result) => maybe(journal.finish(result)),
    }),
  };
};

/** A workflow with everything that is hard to replay: parallel steps, a failure that is caught, and a race. */
const intricate = () => {
  const lines: Array<string> = [];
  const work = (name: string, ms = 1) =>
    step(name, Effect.suspend(() => Effect.as(Effect.andThen(Effect.sync(() => lines.push(name)), Effect.sleep(ms)), name)));
  const flow: AnyWorkflow = workflow(TRIAL.workflow.name, { version: TRIAL.workflow.version, input: Schema.Json }, () =>
    Effect.gen(function* () {
      const facts = yield* work("research");
      const drafts = yield* Effect.forEach([3, 1, 2], (n) => work(`draft-${n}`, n * 2), { concurrency: 2 });
      const caught = yield* step("bad", new StepError(busy)).pipe(Effect.catchTag("StepFailed", ({ message }) => Effect.succeed(message)));
      const first = yield* Effect.raceFirst(work("fast"), work("slow", 30));
      const { by } = yield* humanReview("approve");
      const { score } = yield* judge("judge", { handler: Effect.succeed({ score: 90 }) });
      return [facts, ...drafts, caught, first, by, score];
    }),
  );
  return { flow, lines, value: ["research", "draft-3", "draft-1", "draft-2", busy.message, "fast", "ann", 90] };
};

export const journalRules: ReadonlyArray<JournalRule> = [
  {
    rule: "a finished step answers with its first outcome, and its cost counts once",
    check: Effect.fnUntraced(function* (open, same) {
      const run = yield* (yield* open()).claim;
      same(yield* start(run, "write"), { next: "run", runSpentMillicents: 0 });
      same(yield* finish(run, "write", ok("one"), 40), { next: "continue", outcome: ok("one") });
      same(yield* finish(run, "write", ok("two"), 40), { next: "continue", outcome: ok("one") });
      same(yield* start(run, "write"), { next: "finished", outcome: ok("one") });
      same(yield* start(run, "next"), { next: "run", runSpentMillicents: 40 });
    }),
  },
  {
    rule: "what a step cost counts once for each attempt, also when its report is refused or comes too late",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const old = yield* trial.claim;
      yield* start(old, "write");
      const stop = (name: string, costMillicents: number) => old.stopStep({ name, costMillicents });
      same(yield* stop("write", 25), { recorded: true });
      same(yield* stop("write", 25), { recorded: false });
      same(yield* refusal(stop("never-started", 3)), "refused");
      same(yield* start(old, "draw"), { next: "run", runSpentMillicents: 28 });
      const run = yield* trial.claim;
      for (const _ of [1, 2]) same(yield* refusal(finish(old, "draw", ok(), 10)), "lease_lost");
      same(yield* start(run, "write"), { next: "run", runSpentMillicents: 38, startedBefore: true });
      yield* finish(run, "write", ok(), 25);
      same(yield* start(run, "draw"), { next: "run", runSpentMillicents: 63, startedBefore: true });
    }),
  },
  {
    rule: "a step that was not started, a name used for two kinds and a value that is too large are refused",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      const large = ok("x".repeat(MAX_ENTRY_VALUE_CHARS));
      same(yield* refusal(finish(run, "write", ok())), "refused");
      yield* start(run, "write");
      same(yield* refusal(run.startStep({ name: "write", kind: "eval" })), "refused");
      same(yield* refusal(run.finishStep({ name: "write", kind: "eval", outcome: ok(), durationMs: 1 })), "refused");
      same(yield* refusal(run.askWait(signal("write"))), "refused");
      same(yield* refusal(finish(run, "write", large, 7)), "refused");
      same(yield* start(run, "write"), { next: "run", runSpentMillicents: 7 });
      yield* finish(run, "write", ok());
      yield* run.askWait(signal("go"));
      same(yield* refusal(start(run, "go")), "refused");
      same(yield* refusal(run.finish({ outcome: large })), "refused");
      same(yield* trial.status, "running");
    }),
  },
  {
    rule: "a step is told that an earlier attempt started it and did not finish it",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const fresh = { next: "run", runSpentMillicents: 0 } as const;
      const again = { ...fresh, startedBefore: true };
      const first = yield* trial.claim;
      for (const _ of [1, 2]) same(yield* start(first, "write"), fresh);
      const second = yield* trial.claim;
      // Also when the first answer was lost and the worker asks once more.
      for (const _ of [1, 2]) same(yield* start(second, "write"), again);
      yield* finish(second, "write", ok());
      same(yield* start(second, "draw"), fresh);
      yield* failForNow(second, "draw");
      const third = yield* trial.claim;
      same(yield* start(third, "draw"), again);

      // The end of a run forgets a step that was under way, and what it did is there all the same.
      yield* trial.requestCancel;
      yield* third.finish({ outcome: ok() });
      yield* trial.rerun;
      const fourth = yield* trial.claim;
      for (const _ of [1, 2]) same(yield* start(fourth, "draw"), again, "after a run that was cancelled");
      yield* finish(fourth, "draw", ok());
      yield* putDown(fourth, "ok");
      yield* trial.sendBack("ok", "draw", "bolder");
      const feedback = { step: "draw", note: "bolder", previous: null };
      same(yield* start(yield* trial.claim, "draw"), { ...fresh, feedback }, "after it finished");
    }),
  },
  {
    rule: "every step gets the full number of tries, and the failure of the last one is kept",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      for (const name of ["a", "b"]) {
        for (const _ of [1, 2]) {
          same(yield* failForNow(yield* trial.claim, name), "retry", name);
          same(yield* trial.status, "queued", name);
        }
        const run = yield* trial.claim;
        yield* done(run, name);
        // Moving on and waiting are no failures.
        yield* run.leave({ reason: "elsewhere", step: "next", needs: [] });
      }
      for (const _ of [1, 2]) same(yield* failForNow(yield* trial.claim, "c"), "retry");
      const last = yield* trial.claim;
      same(yield* failForNow(last, "c"), "continue");
      same(yield* start(last, "c"), { next: "finished", outcome: { ok: false, error: busy } });
      // A failure that was kept is an end too: what the workflow does about it has its own tries.
      same(yield* failForNow(last, "instead"), "retry");
      for (const status of ["queued", "failed"] as const) {
        yield* (yield* trial.claim).leave({ reason: "retry", step: "instead", error: busy });
        same(yield* trial.status, status);
      }
    }),
  },
  {
    rule: "a provider that has no room uses up no tries for a day, and other failures and tries that were paid for do",
    check: Effect.fnUntraced(function* (open, same) {
      const noRoom = { signature: "provider_rate_limit_any", message: "The usage limit is reached" };
      const trial = yield* open();
      for (const error of [noRoom, noRoom, noRoom, busy, noRoom]) same(yield* failForNow(yield* trial.claim, "write", error), "retry");
      // Its worker dies, which is the second of three.
      yield* start(yield* trial.claim, "write");
      same(yield* failForNow(yield* trial.claim, "write"), "continue", "the third failure of another kind");
      // The last attempt was lost as well, which is the first of three.
      for (const next of ["retry", "continue"] as const) same(yield* failForNow(yield* trial.claim, "paint", noRoom, 40), next, "paid for each time");
      for (const _ of [1, 2, 3]) same(yield* failForNow(yield* trial.claim, "draw", noRoom), "retry");
      yield* trial.passTime(86_400_000);
      same(yield* failForNow(yield* trial.claim, "draw", noRoom), "continue", "a day later");
    }),
  },
  {
    rule: "an attempt whose worker died counts as a try, and what a step only noted is no progress",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      for (const attempt of [1, 2]) {
        const run = yield* trial.claim;
        yield* start(run, "film");
        yield* done(run, noteName("film", `job-${attempt}`));
      }
      same(yield* failForNow(yield* trial.claim, "film"), "continue");
      const reviewed = yield* open();
      yield* done(yield* reviewed.claim, "draft");
      // The one that finished the draft died, so this is the second of three.
      yield* putDown(yield* reviewed.claim, "ok");
      yield* reviewed.sendBack("ok", "draft", "again");
      same(yield* failForNow(yield* reviewed.claim, "draft"), "retry", "sent back by a reviewer");
      same(yield* failForNow(yield* reviewed.claim, "draft"), "continue", "sent back by a reviewer");
    }),
  },
  {
    rule: "an answer to a wait gives no new tries, and an attempt that ends waiting takes none",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      yield* done(yield* trial.claim, "write");
      // The attempt that finished it ends with its worker, so that is a try as well.
      same(yield* failForNow(yield* trial.claim, "draw"), "retry");
      const waiting = yield* trial.claim;
      yield* waiting.askWait(signal("go"));
      yield* waitFor(waiting, "go");
      yield* trial.signal("go", "now");
      same(yield* failForNow(yield* trial.claim, "send"), "continue");

      const patient = yield* open();
      for (let n = 0; n < TRIAL.maxAttempts + 2; n += 1) {
        const run = yield* patient.claim;
        yield* run.askWait(signal(`go-${n}`));
        yield* waitFor(run, `go-${n}`);
        yield* patient.signal(`go-${n}`, "now");
      }
      same(yield* failForNow(yield* patient.claim, "send"), "retry");
    }),
  },
  {
    rule: "a worker that is stopped hands the run back, which is no try, unless the run is to be cancelled",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      yield* start(yield* trial.claim, "write");
      for (let stop = 0; stop <= TRIAL.maxAttempts; stop += 1) {
        const run = yield* trial.claim;
        yield* start(run, "write");
        yield* trial.handBack;
        same(yield* trial.status, "queued");
        same(yield* refusal(start(run, "write")), "lease_lost");
      }
      // The first of three died.
      same(yield* failForNow(yield* trial.claim, "write"), "retry");
      same(yield* failForNow(yield* trial.claim, "write"), "continue");
      yield* trial.requestCancel;
      yield* trial.handBack;
      same(yield* trial.status, "cancelled");
    }),
  },
  {
    rule: "a worker that dies with the last try gives the workflow the failure of the steps it was at, which have used up their tries only",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const early = yield* trial.claim;
      yield* done(early, "reserve");
      yield* start(early, "loser");
      for (const _ of [2, 3]) {
        const run = yield* trial.claim;
        yield* start(run, "film");
        yield* start(run, "sound");
        yield* start(run, noteName("film", "job"));
      }
      const told = yield* trial.claim;
      const lost = (yield* told.open).finished.filter(({ outcome }) => !outcome.ok);
      same(lost.map(({ name, outcome }) => [name, outcome.ok ? "" : outcome.error.signature]), [["film", "worker_lost"], ["sound", "worker_lost"]]);
      same((yield* start(told, "loser")).next, "run");
      // The attempt that was lost is the first try of what comes next, as when a step reports its last failure.
      same(yield* failForNow(told, "instead"), "retry");
      const last = yield* trial.claim;
      same(yield* failForNow(last, "instead"), "continue");

      // Nobody heard how the step ended, so when the run is run again it is told that it was started before.
      yield* last.finish({ outcome: { ok: false, error: { signature: "worker_lost", message: "Its worker went away" } } });
      yield* trial.rerun;
      same(yield* start(yield* trial.claim, "film"), { next: "run", runSpentMillicents: 0, startedBefore: true }, "after a rerun");
    }),
  },
  {
    rule: "a worker that dies with the last try before it starts a step, or while the run is to be cancelled, ends the run",
    check: Effect.fnUntraced(function* (open, same) {
      for (const status of ["failed", "cancelled"] as const) {
        const trial = yield* open();
        const tries = status === "failed" ? TRIAL.maxAttempts : 1;
        for (let attempt = 1; attempt <= tries; attempt += 1) {
          const run = yield* trial.claim;
          if (attempt < TRIAL.maxAttempts) yield* start(run, "write");
        }
        if (status === "cancelled") yield* trial.requestCancel;
        same(yield* refusal(start(yield* trial.claim, "write")), "lease_lost", status);
        same(yield* trial.status, status);
        yield* trial.rerun;
        same(yield* start(yield* trial.claim, "write"), { next: "run", runSpentMillicents: 0, startedBefore: true }, status);
      }
    }),
  },
  {
    rule: "a run whose last verdict is below the pass mark or has a blocker ends failed, unless it was approved since",
    check: Effect.fnUntraced(function* (open, same) {
      const cases: ReadonlyArray<readonly [score: number, blockers: number, approved: boolean, status: MemoryRunStatus]> = [
        [80, 0, false, "completed"],
        [79, 0, false, "failed"],
        [95, 1, false, "failed"],
        [10, 2, true, "completed"],
      ];
      for (const [score, blockers, approved, status] of cases) {
        const trial = yield* open();
        let run = yield* trial.claim;
        yield* judged(run, "judge-1", 90);
        yield* judged(run, "judge-2", score, blockers);
        if (approved) {
          yield* putDown(run, "ok");
          yield* trial.approve("ok");
          run = yield* trial.claim;
        }
        yield* run.finish({ outcome: ok("the work") });
        same(yield* trial.status, status, `${score} with ${blockers} blockers`);
      }
      const trial = yield* open();
      const run = yield* trial.claim;
      yield* judged(run, "judge-1", 10);
      yield* putDown(run, "ok");
      yield* trial.approve("ok");
      const again = yield* trial.claim;
      yield* judged(again, "judge-2", 10);
      yield* again.finish({ outcome: ok() });
      same(yield* trial.status, "failed", "judged after the approval");
    }),
  },
  {
    rule: "a review waits for a person, or passes by the factory's rule",
    check: Effect.fnUntraced(function* (open, same) {
      const auto = { approvalMode: "auto_approve" } as const;
      const strict = { ...auto, autoApproveMinScore: 90 };
      const cases: ReadonlyArray<readonly [rule: ApprovalRule, score: number | undefined, blockers: number, state: "ready" | "waiting"]> = [
        [{}, 100, 0, "waiting"],
        [auto, undefined, 0, "ready"],
        [auto, 80, 0, "ready"],
        [auto, 79, 0, "waiting"],
        [auto, 95, 1, "waiting"],
        [strict, 90, 0, "ready"],
        [strict, 89, 0, "waiting"],
        [strict, undefined, 0, "waiting"],
      ];
      for (const [rule, score, blockers, state] of cases) {
        const run = yield* (yield* open(rule)).claim;
        if (score !== undefined) yield* judged(run, "judge", score, blockers);
        const reply = yield* run.askWait(review("ok"));
        const about = JSON.stringify({ ...rule, score, blockers });
        same(reply.state, state, about);
        same(isAutomatic(reply), state === "ready", about);
      }
    }),
  },
  {
    rule: "signals are taken in the order they were sent, each of them once",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      yield* trial.signal("go", "first");
      yield* trial.signal("go", "second");
      let run = yield* trial.claim;
      yield* done(run, "write");
      for (const value of ["first", "second", "late"]) {
        same(yield* run.askWait(signal("go")), { state: "ready", outcome: ok(value) }, value);
        // One that comes when the wait has its answer is kept for the next time it is asked for.
        if (value === "second") yield* trial.signal("go", "late");
        yield* putDown(run, "ok");
        yield* trial.sendBack("ok", "write", "again");
        run = yield* trial.claim;
        yield* done(run, "write");
      }
      same(yield* run.askWait(signal("go")), { state: "waiting" });
    }),
  },
  {
    rule: "a run that ends names the signals it never used",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      for (const name of ["stop", "never-sent"]) yield* run.askWait(signal(name));
      for (const name of ["note", "used", "note", "stop"]) yield* trial.signal(name, "x");
      same(yield* run.askWait(signal("used")), { state: "ready", outcome: ok("x") });
      same(yield* trial.unusedSignals, [], "while it goes on");
      yield* run.finish({ outcome: ok(), signalsGivenUp: ["stop", "never-sent"] });
      same(yield* trial.unusedSignals, ["note", "stop"]);

      const fine = yield* open();
      yield* fine.signal("go", "x");
      const other = yield* fine.claim;
      yield* other.askWait(signal("go"));
      yield* other.finish({ outcome: ok() });
      same(yield* fine.unusedSignals, [], "when it used them all");
    }),
  },
  {
    rule: "a signal that does not fit what its wait accepts is refused, or set aside when it came early",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      const accepts = acceptedBy(Schema.Struct({ pages: Schema.Number }));
      same(yield* trial.signal("early", { pages: "ten" }), true);
      same(yield* trial.signal("early", { pages: 10 }), true);
      same(yield* run.askWait({ ...signal("early"), accepts }), { state: "ready", outcome: ok({ pages: 10 }) });
      yield* trial.signal("early-too", {});
      for (const name of ["early-too", "go"]) same(yield* run.askWait({ ...signal(name), accepts }), { state: "waiting" }, name);
      yield* waitFor(run, "go");
      same(yield* trial.signal("go", { pages: null }), false);
      same(yield* trial.status, "waiting");
      same(yield* trial.signal("go", { pages: 3, more: true }), true);
      same(yield* trial.status, "queued");
      same(yield* (yield* trial.claim).askWait({ ...signal("go"), accepts }), { state: "ready", outcome: ok({ pages: 3, more: true }) });
    }),
  },
  {
    rule: "a run that failed because a signal could not be read waits for that signal again when it is run again",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      yield* done(run, "write");
      for (const name of ["first", "go"]) {
        yield* trial.signal(name, 7);
        yield* run.askWait(signal(name));
      }
      yield* run.finish({ outcome: { ok: false, error: { signature: VALUE_UNREADABLE, message: "It is no text", step: "go" } } });
      yield* trial.rerun;
      const again = yield* trial.claim;
      same(namesIn(yield* again.open), ["write", "first"]);
      same(yield* again.askWait(signal("go")), { state: "waiting" });
    }),
  },
  {
    rule: "a reviewer sends the run back only to what has finished and still stands, and not to a note",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      yield* done(run, "write");
      yield* start(run, "clip");
      yield* done(run, noteName("clip", "job"));
      yield* run.askWait(signal("go"));
      yield* putDown(run, "ok");
      for (const to of ["ok", "go", "clip", noteName("clip", "job"), "nothing"]) same(yield* trial.sendBack("ok", to, "again"), false, to);
      same(yield* trial.status, "waiting");
      same(yield* trial.sendBack("ok", "write", "again"), true);
      same(yield* trial.status, "queued");
    }),
  },
  {
    rule: "a signal may not have the name that a reviewer's decision is sent under",
    check: Effect.fnUntraced(function* (open, same) {
      const run = yield* (yield* open()).claim;
      same(yield* refusal(run.askWait(signal("human_approval"))), "refused");
      same(yield* run.askWait(review("human_approval")), { state: "waiting" });
    }),
  },
  {
    rule: "a timer rings when its time has passed, and a time that is none is refused",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      same(yield* run.askWait(timer("now", 0)), { state: "ready", outcome: ok() });
      for (const ms of [-1, Number.NaN, MAX_TIMER_MS + 1]) same(yield* refusal(run.askWait(timer("bad", ms))), "refused", String(ms));
      same(yield* run.askWait(timer("nap", 60_000)), { state: "waiting" });
      // One that is under way keeps its time.
      same(yield* run.askWait(timer("nap", -1)), { state: "waiting" });
      yield* waitFor(run, "nap");
      yield* trial.passTime(50_000);
      same(yield* trial.status, "waiting");
      yield* trial.passTime(10_000);
      same(yield* trial.status, "queued");
      same(yield* (yield* trial.claim).askWait(timer("nap", 60_000)), { state: "ready", outcome: ok() });
    }),
  },
  {
    rule: "timers that are due at the same time finish in the order of their time",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      yield* run.askWait(timer("two-hours", 7_200_000));
      yield* run.askWait(timer("one-hour", 3_600_000));
      yield* run.askWait(timer("a-day", 86_400_000));
      yield* waitFor(run, "two-hours", "one-hour", "a-day");
      yield* trial.passTime(10_800_000);
      same(namesIn(yield* (yield* trial.claim).open), ["one-hour", "two-hours"]);
    }),
  },
  {
    rule: "a run is put down only for waits it asked for, and only their answers wake it",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      yield* done(run, "write");
      for (const names of [[], ["write"], ["nope"]]) same(yield* refusal(waitFor(run, ...names)), "refused", names.join());
      same(yield* trial.status, "running");
      for (const name of ["old", "new"]) yield* run.askWait(signal(name));
      yield* waitFor(run, "new");
      yield* trial.signal("old", "x");
      same(yield* trial.status, "waiting");
      yield* trial.signal("new", "y");
      same(yield* trial.status, "queued");
      const again = yield* trial.claim;
      same(yield* again.askWait(signal("old")), { state: "ready", outcome: ok("x") });
      yield* again.askWait(signal("last"));
      yield* trial.signal("last", "just in time");
      same(yield* trial.status, "running");
      yield* waitFor(again, "last");
      same(yield* trial.status, "queued");
      yield* putDown(yield* trial.claim, "ok");
      yield* trial.signal("ok", "no answer to a review");
      same(yield* trial.status, "waiting");
    }),
  },
  {
    rule: "a run that is sent back forgets the step and what came after it, and tells the step until it has finished",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      yield* start(run, "text");
      yield* start(run, "image");
      yield* done(run, "beside");
      yield* finish(run, "image", ok("picture"));
      yield* finish(run, "text", ok("one"));
      yield* done(run, "after");
      yield* putDown(run, "ok");
      yield* trial.sendBack("ok", "text", "warmer");
      const second = yield* trial.claim;
      const opened = yield* second.open;
      same(namesIn(opened), ["beside", "image"]);
      same(opened.feedback, { step: "text", note: "warmer", previous: "one" });
      yield* failForNow(second, "text");
      const third = yield* trial.claim;
      same((yield* third.open).feedback, { step: "text", note: "warmer", previous: "one" });
      yield* start(third, "text");
      yield* finish(third, "text", failed("no_idea"));
      same((yield* third.open).feedback, undefined);
      yield* putDown(third, "ok");
      yield* trial.sendBack("ok", "text", "try again");
      // It made nothing the last time, so it is shown what it made before that.
      same((yield* (yield* trial.claim).open).feedback, { step: "text", note: "try again", previous: "one" });
    }),
  },
  {
    rule: "a step is told what it was sent back with until it finishes well, also when the run is sent back to another one meanwhile",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const told = (journal: RunJournal, name: string) => Effect.map(start(journal, name), (reply) => (reply.next === "run" ? (reply.feedback ?? "nothing") : reply.next));
      const sentBack = Effect.fnUntraced(function* (journal: RunJournal, to: string, note: string) {
        yield* putDown(journal, "ok");
        yield* trial.sendBack("ok", to, note);
        return yield* trial.claim;
      });
      const shorter = { step: "text", note: "shorter", previous: "long" };
      let run = yield* trial.claim;
      yield* done(run, "write");
      yield* start(run, "text");
      yield* start(run, "image");
      yield* finish(run, "image", ok("cold"));
      yield* finish(run, "text", ok("long"));
      run = yield* sentBack(run, "text", "shorter");
      run = yield* sentBack(run, "image", "warmer");
      same(yield* told(run, "text"), shorter);
      same(yield* told(run, "image"), { step: "image", note: "warmer", previous: "cold" });
      yield* finish(run, "image", ok("warm"));
      yield* run.leave({ reason: "elsewhere", step: "text", needs: [] });
      run = yield* trial.claim;
      same(yield* told(run, "text"), shorter);
      yield* finish(run, "text", failed("no_idea"));
      yield* run.finish({ outcome: failed("no_idea") });
      yield* trial.rerun;
      run = yield* trial.claim;
      same(yield* told(run, "text"), shorter, "after it failed for good");
      yield* finish(run, "text", ok("short"));
      run = yield* sentBack(run, "write", "new topic");
      same(yield* told(run, "write"), { step: "write", note: "new topic", previous: "write" });
      yield* finish(run, "write", ok("other"));
      for (const name of ["text", "image"]) same(yield* told(run, name), "nothing", name);
    }),
  },
  {
    rule: "what a step noted is there for its later attempts: after a crash, a retry, a rerun and a send-back to it",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const note = noteName("film", "job");
      const first = yield* trial.claim;
      yield* start(first, "film");
      yield* done(first, note);
      // Never saved, so it is no note.
      yield* start(first, noteName("film", "lost"));

      const second = yield* trial.claim;
      same(namesIn(yield* second.open), [note], "after a crash");
      same(yield* failForNow(second, "film"), "retry");
      const third = yield* trial.claim;
      same(namesIn(yield* third.open), [note], "after a retry");
      yield* start(third, "film");
      yield* finish(third, "film", failed("refused"));
      yield* third.finish({ outcome: failed("refused") });
      yield* trial.rerun;
      const fourth = yield* trial.claim;
      same(namesIn(yield* fourth.open), [note], "after a rerun");
      yield* done(fourth, "film");
      yield* putDown(fourth, "ok");
      yield* trial.sendBack("ok", "film", "Slower");
      same(namesIn(yield* (yield* trial.claim).open), [note], "after a send-back");
    }),
  },
  {
    rule: "a failed run that is run again keeps what finished, and starts the rest anew",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      yield* done(run, "write");
      yield* run.askWait(timer("deadline", 60_000));
      yield* start(run, "send");
      yield* finish(run, "send", failed("no_address"));
      yield* run.finish({ outcome: failed("no_address") });
      same(yield* trial.status, "failed");
      // The timers of an ended run went with it, also when their time comes.
      yield* trial.passTime(70_000);
      yield* trial.rerun;
      same(yield* trial.status, "queued");
      const again = yield* trial.claim;
      same(namesIn(yield* again.open), ["write"]);
      same(yield* again.askWait(timer("deadline", 60_000)), { state: "waiting" });
      yield* waitFor(again, "deadline");
      yield* trial.passTime(20_000);
      same(yield* trial.status, "waiting");
    }),
  },
  {
    rule: "what a new entry came instead of is recorded once in an attempt, and not of a run that went back",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const first = yield* trial.claim;
      yield* done(first, "charge");
      yield* start(first, "mail");
      const second = yield* trial.claim;
      const instead = { kind: "step", insteadOf: "charge" } as const;
      // "mail" is not new, so nothing went another way there.
      yield* second.startStep({ name: "mail", ...instead });
      same(yield* trial.diverged, []);
      yield* second.startStep({ name: "charge-card", ...instead });
      yield* second.startStep({ name: "charge-card", ...instead });
      yield* second.startStep({ name: "receipt", ...instead });
      const third = yield* trial.claim;
      yield* third.askWait(review("ok"), "charge");
      const found = [{ attempt: 2, name: "charge-card", insteadOf: "charge" }, { attempt: 3, name: "ok", insteadOf: "charge" }];
      same(yield* trial.diverged, found);
      yield* waitFor(third, "ok");
      yield* trial.sendBack("ok", "charge", "again");
      yield* (yield* trial.claim).startStep({ name: "charge-cash", ...instead });
      same(yield* trial.diverged, found);
    }),
  },
  {
    rule: "a journal that is full starts nothing new, still answers and finishes what is in it, and has room again once the run is sent back",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const run = yield* trial.claim;
      yield* done(run, "write");
      yield* start(run, "draw");
      yield* run.askWait(review("ok"));
      yield* trial.fill(run, MAX_LIVE_ENTRIES - 4);
      yield* done(run, noteName("draw", "job"));
      same(yield* refusal(start(run, "more")), "refused");
      same(yield* refusal(start(run, noteName("draw", "more"))), "refused");
      same(yield* refusal(run.askWait(timer("nap", 1))), "refused");
      same(yield* start(run, "write"), { next: "finished", outcome: ok("write") });
      same(yield* start(run, "draw"), { next: "run", runSpentMillicents: 0 });
      same(yield* finish(run, "draw", ok("drawn")), { next: "continue", outcome: ok("drawn") });
      same(yield* run.askWait(review("ok")), { state: "waiting" });
      yield* waitFor(run, "ok");
      yield* trial.sendBack("ok", "write", "again");
      const again = yield* trial.claim;
      for (const name of ["write", "more"]) same((yield* start(again, name)).next, "run", name);
    }),
  },
  {
    rule: "a run that is to be cancelled starts no step or wait, and ends cancelled however it is let go of",
    check: Effect.fnUntraced(function* (open, same) {
      const ends: ReadonlyArray<(run: RunJournal) => Effect.Effect<object, JournalError>> = [
        (run) => run.finish({ outcome: ok() }),
        (run) => waitFor(run, "go"),
        (run) => run.leave({ reason: "elsewhere", step: "next", needs: [] }),
        (run) => run.leave({ reason: "retry", step: "next", error: busy }),
      ];
      for (const end of ends) {
        const trial = yield* open();
        const run = yield* trial.claim;
        yield* start(run, "write");
        yield* run.askWait(signal("go"));
        yield* trial.requestCancel;
        same(yield* finish(run, "write", ok("kept")), { next: "continue", outcome: ok("kept") });
        same(yield* start(run, "next"), { next: "cancel" });
        const child = { kind: "child", name: "part", factoryId: "trial", title: "Part", input: null } as const;
        for (const wait of [signal("go"), signal("other"), timer("nap", 1000), review("ok"), child]) same(yield* run.askWait(wait), { state: "cancelled" }, wait.name);
        yield* end(run);
        same(yield* trial.status, "cancelled");
      }
    }),
  },
  {
    rule: "an attempt that no longer holds the run is refused everything",
    check: Effect.fnUntraced(function* (open, same) {
      const trial = yield* open();
      const old = yield* trial.claim;
      yield* start(old, "write");
      const run = yield* trial.claim;
      const calls = (journal: RunJournal): ReadonlyArray<Effect.Effect<object, JournalError>> => [
        journal.open,
        start(journal, "write"),
        finish(journal, "write", ok("old")),
        journal.stopStep({ name: "write", costMillicents: 1 }),
        journal.askWait(signal("go")),
        waitFor(journal, "write"),
        journal.finish({ outcome: ok() }),
      ];
      for (const call of calls(old)) same(yield* refusal(call), "lease_lost");
      same(yield* finish(run, "write", ok("new")), { next: "continue", outcome: ok("new") });
      yield* run.finish({ outcome: ok() });
      same(yield* trial.status, "completed");
      for (const call of calls(run)) same(yield* refusal(call), "lease_lost");
    }),
  },
  ...[false, true].map(
    (reached): JournalRule => ({
      rule: `a worker that dies at any call repeats nothing that finished, and the run ends the same (the call reached the journal: ${reached})`,
      check: Effect.fnUntraced(function* (open, same) {
        /** Runs to the end, dying once at the given call, and answers with how many calls that took. */
        const runDyingAt = Effect.fnUntraced(function* (at: number) {
          const about = `died at call ${at}`;
          const { flow, lines, value } = intricate();
          const trial = yield* open();
          const death = yield* Deferred.make<void>();
          const dying = dyingAt(at, reached, death);
          let result: EntryOutcome | undefined;
          let died = false;
          while ((yield* trial.status) !== "completed") {
            if ((yield* trial.status) === "waiting") yield* trial.approve("approve");
            const claimed = yield* trial.claim;
            const journal: RunJournal = {
              ...claimed,
              finish: (ended) => {
                result = ended.outcome;
                return claimed.finish(ended);
              },
            };
            const before = died ? { lines: lines.length, kept: namesIn(yield* claimed.open) } : undefined;
            const attempt = Effect.asVoid(runWorkflow(flow, { journal: died ? journal : dying.wrap(journal), host: testHost() }));
            yield* died ? attempt : Effect.raceFirst(attempt, Deferred.await(death));
            died ||= yield* Deferred.isDone(death);
            if (!before) continue;
            const repeated = lines.slice(before.lines).filter((name) => before.kept.includes(name) || (name === "slow" && before.kept.includes("fast")));
            // The loser of a race that was decided does not start again either.
            same(repeated, [], about);
          }
          same(result, { ok: true, value }, about);
          return { died, calls: dying.calls() };
        });
        const { calls } = yield* runDyingAt(Number.POSITIVE_INFINITY);
        same(calls > 15, true);
        for (let at = 1; at <= calls; at += 1) same((yield* runDyingAt(at)).died, true, `at call ${at}`);
      }),
    }),
  ),
];
