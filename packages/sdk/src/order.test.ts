/** A replay sees things end in the order the journal kept them, so the live run must see them in that order too. */
import { Deferred, Effect, Schema } from "effect";
import { DurableDeferred } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { type AnyWorkflow, humanReview, JournalError, runChild, type RunJournal, sleep, step, StepContext, StepError, type StepFailed, waitForSignal, workflow, type WorkflowServices } from "./index";
import { noteName } from "./protocol";
import { type MemoryRun, memoryRun, testHost } from "./testing";

const run = Effect.runPromise;
const options = { version: 1, input: Schema.Null };
const makeRun = (flow: AnyWorkflow) => memoryRun({ workflow: flow, input: null });
const attemptOf = (flow: AnyWorkflow, memory: MemoryRun, journal: RunJournal = memory.claim()) => runWorkflow(flow, { journal, host: testHost() });
const approved = { ok: true, value: { by: "ann", automatic: false } } as const;

describe("a wait that is answered while the run is on a worker", () => {
  const child = workflow("child", { ...options, output: Schema.String }, () => Effect.succeed("x"));
  const waits = {
    signal: waitForSignal("answer", Schema.String),
    timer: Effect.as(sleep("answer", "1 minute"), "answered"),
    child: runChild("answer", child, { factoryId: "f", title: "t", input: null }),
  };

  // @spec INV-WF-002, INV-WF-038
  it.each(["signal", "timer", "child"] as const)("wins a race against a step that ends after it, live as in a replay: %s", (kind) =>
    run(
      Effect.gen(function* () {
        const taken: Array<string> = [];
        let answer = () => {};
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            const slow = step("slow", Effect.sync(() => (answer(), "slow")).pipe(Effect.delay(5)));
            // With a little to do after its answer.
            const answered = Effect.andThen(waits[kind], Effect.promise(() => Promise.resolve("answered")));
            const first = yield* Effect.raceFirst(answered, slow);
            yield* step(`after-${first}`, Effect.sync(() => (taken.push(first), first)));
            yield* humanReview("approve");
            return first;
          }),
        );
        const memory = makeRun(flow);
        answer = () => (kind === "timer" ? memory.passTime("1 minute") : memory.answer("answer", { ok: true, value: "answered" }));
        yield* attemptOf(flow, memory);
        memory.answer("approve", approved);
        yield* attemptOf(flow, memory);
        expect(memory.outcome()).toEqual({ ok: true, value: "answered" });
        expect(taken).toEqual(["answered"]);
      }),
    ),
  );
});

/** A race that the live attempt and its replay must see alike, and what each took to have won. */
type Racer = Effect.Effect<string, StepFailed, WorkflowServices>;
const raceOf = (one: Racer, other: Racer, journalOf: (journal: RunJournal, memory: MemoryRun) => RunJournal) =>
  Effect.gen(function* () {
    const taken: Array<string> = [];
    const flow = workflow("w", options, () =>
      Effect.gen(function* () {
        taken.push(yield* Effect.raceFirst(one, other));
        return (yield* humanReview("approve")).by;
      }),
    );
    const memory = makeRun(flow);
    yield* attemptOf(flow, memory, journalOf(memory.claim(), memory));
    memory.answer("approve", approved);
    yield* attemptOf(flow, memory);
    return taken;
  });

it("a step beats an answer that came after it, though both are there when the journal is read", () =>
  run(
    Effect.gen(function* () {
      const taken = yield* raceOf(waitForSignal("late", Schema.String), step("quick", Effect.delay(Effect.succeed("quick"), 5)), (journal, memory) => ({
        ...journal,
        finishStep: (finished) => Effect.tap(journal.finishStep(finished), () => Effect.sync(() => memory.answer("late", { ok: true, value: "late" }))),
      }));
      expect(taken).toEqual(["quick", "quick"]);
    }),
  ));

it("an answer beats one that was there when its wait began, but was taken up after it", () =>
  run(
    Effect.gen(function* () {
      const second = Effect.andThen(step("before", Effect.delay(Effect.succeed("done"), 5)), waitForSignal("second", Schema.String));
      const taken = yield* raceOf(waitForSignal("first", Schema.String), second, (journal, memory) => ({
        ...journal,
        askWait: (wait) =>
          Effect.suspend(() => {
            if (wait.name === "second") for (const name of ["first", "second"]) memory.answer(name, { ok: true, value: name });
            return journal.askWait(wait);
          }),
      }));
      expect(taken).toEqual(["first", "first"]);
    }),
  ));

it("the journal is read again only while something waits", () =>
  run(
    Effect.gen(function* () {
      let reads = 0;
      const quick = (name: string) => step(name, Effect.succeed(name));
      const flow = workflow("w", options, () =>
        Effect.gen(function* () {
          yield* quick("a");
          yield* Effect.raceFirst(waitForSignal("never", Schema.String), Effect.andThen(quick("b"), step("c", Effect.delay(Effect.succeed("c"), 5))));
          yield* quick("d");
          return yield* quick("e");
        }),
      );
      const memory = makeRun(flow);
      const journal = memory.claim();
      yield* attemptOf(flow, memory, { ...journal, open: Effect.tap(journal.open, () => Effect.sync(() => (reads += 1))) });
      expect(memory.outcome()).toEqual({ ok: true, value: "e" });
      // At the start, and after b and c.
      expect(reads).toBe(3);
    }),
  ));

it("a wait whose answer is slow to arrive still comes before a step that was saved after it", () =>
  run(
    Effect.gen(function* () {
      const saved = yield* Deferred.make<void>();
      const taken: Array<string> = [];
      const flow = workflow("w", options, () =>
        Effect.gen(function* () {
          const quick = step("quick", Effect.as(Deferred.await(saved), "quick"));
          const first = yield* Effect.raceFirst(waitForSignal("early", Schema.String), quick);
          taken.push(first);
          yield* humanReview("approve");
          return first;
        }),
      );
      const memory = makeRun(flow);
      memory.answer("early", { ok: true, value: "early" });
      const journal = memory.claim();
      const slowly: RunJournal = {
        ...journal,
        askWait: (wait) => journal.askWait(wait).pipe(Effect.tap(Deferred.succeed(saved, undefined)), Effect.tap(Effect.sleep(20))),
      };
      yield* attemptOf(flow, memory, slowly);
      memory.answer("approve", approved);
      yield* attemptOf(flow, memory);
      expect(taken).toEqual(["early", "early"]);
    }),
  ));

// @spec INV-WF-038
it("a wait of an earlier attempt that ended before a step was saved beats it, though it was not asked for again yet", () =>
  run(
    Effect.gen(function* () {
      const taken: Array<string> = [];
      const quick = step(
        "quick",
        StepContext.use(({ attempt }) => (attempt === 1 ? new StepError({ signature: "busy", message: "busy", retryable: true }) : Effect.succeed("quick"))),
      );
      const flow = workflow("w", options, () =>
        Effect.gen(function* () {
          yield* step("before", Effect.succeed("done"));
          taken.push(yield* Effect.raceFirst(quick, waitForSignal("early", Schema.String)));
          return (yield* humanReview("approve")).by;
        }),
      );
      const memory = makeRun(flow);
      yield* attemptOf(flow, memory);
      const journal = memory.claim();
      const answered = Effect.sync(() => memory.answer("early", { ok: true, value: "early" }));
      yield* attemptOf(flow, memory, { ...journal, startStep: (entry) => Effect.tap(journal.startStep(entry), answered) });
      memory.answer("approve", approved);
      yield* attemptOf(flow, memory);
      expect(taken).toEqual(["early", "early"]);
    }),
  ));

// @spec INV-WF-038
it("a step loses no race to one that was saved after it when only the answer to its own save was lost", () =>
  run(
    Effect.gen(function* () {
      const down = new JournalError({ reason: "unavailable", message: "down" });
      const quick = (name: string, ms: number) => step(name, Effect.delay(Effect.succeed(name), ms));
      const flow = workflow("w", options, () => Effect.raceFirst(quick("first", 1), quick("second", 20)));
      const memory = makeRun(flow);
      const journal = memory.claim();
      const cutOff: RunJournal = {
        ...journal,
        finishStep: (finished) => Effect.flatMap(journal.finishStep(finished), (reply) => (finished.name === "first" ? down : Effect.succeed(reply))),
      };
      expect(yield* Effect.flip(attemptOf(flow, memory, cutOff))).toEqual(down);
      yield* attemptOf(flow, memory);
      expect(memory.outcome()).toEqual({ ok: true, value: "first" });
    }),
  ));

// @spec INV-WF-038
it("a race has the winner it had when a step before it was tried again, and so finished after it", () =>
  run(
    Effect.gen(function* () {
      const quick = (name: string) => step(name, Effect.succeed(name));
      const flow = workflow("w", options, () => Effect.andThen(quick("again"), Effect.raceFirst(quick("late"), quick("early"))));
      const memory = makeRun(flow);
      const resumed = memory.claim();
      for (const name of ["early", "late", "again"]) {
        yield* resumed.startStep({ name, kind: "step" });
        yield* resumed.finishStep({ name, kind: "step", outcome: { ok: true, value: name }, durationMs: 1 });
      }
      yield* attemptOf(flow, memory);
      expect(memory.outcome()).toEqual({ ok: true, value: "early" });
    }),
  ));

// @spec INV-WF-038
it("a wait that had lost its race does not win the replay when another branch saves a step meanwhile", () =>
  run(
    Effect.gen(function* () {
      const quick = (name: string) => step(name, Effect.succeed(name));
      const raced = Effect.andThen(quick("again"), Effect.raceFirst(quick("winner"), waitForSignal("loser", Schema.String)));
      const flow = workflow("w", options, () => Effect.map(Effect.all([raced, quick("beside")], { concurrency: "unbounded" }), ([won]) => won));
      const memory = makeRun(flow);
      const earlier = memory.claim();
      yield* earlier.askWait({ name: "loser", kind: "signal" });
      yield* earlier.startStep({ name: "winner", kind: "step" });
      yield* earlier.finishStep({ name: "winner", kind: "step", outcome: { ok: true, value: "winner" }, durationMs: 1 });
      memory.answer("loser", { ok: true, value: "loser" });
      yield* attemptOf(flow, memory);
      expect(memory.outcome()).toEqual({ ok: true, value: "winner" });
    }),
  ));

it("a DurableDeferred keeps its first value, though the workflow completes it again itself", () =>
  run(
    Effect.gen(function* () {
      const Answer = DurableDeferred.make("answer", { success: Schema.String });
      const seen: Array<string> = [];
      const flow = workflow("w", options, () =>
        Effect.gen(function* () {
          const first = yield* DurableDeferred.await(Answer);
          seen.push(first);
          yield* DurableDeferred.into(Effect.succeed("own"), Answer);
          yield* humanReview("approve");
          return first;
        }),
      );
      const memory = makeRun(flow);
      yield* attemptOf(flow, memory);
      memory.answer("answer", { ok: true, value: "sent" });
      yield* attemptOf(flow, memory);
      memory.answer("approve", approved);
      yield* attemptOf(flow, memory);
      expect(seen).toEqual(["sent", "sent"]);
      expect(memory.outcome()).toEqual({ ok: true, value: "sent" });
    }),
  ));

it("a DurableDeferred answered while the run is on a worker keeps that value too", () =>
  run(
    Effect.gen(function* () {
      const Answer = DurableDeferred.make("answer", { success: Schema.String });
      const seen: Array<string> = [];
      let send = () => {};
      const flow = workflow("w", options, () =>
        Effect.gen(function* () {
          yield* Effect.all([DurableDeferred.await(Answer), step("slow", Effect.delay(Effect.sync(() => (send(), "slow")), 5))], { concurrency: "unbounded" });
          yield* DurableDeferred.into(Effect.succeed("own"), Answer);
          seen.push(yield* DurableDeferred.await(Answer));
          return (yield* humanReview("approve")).by;
        }),
      );
      const memory = makeRun(flow);
      send = () => memory.answer("answer", { ok: true, value: "sent" });
      yield* attemptOf(flow, memory);
      memory.answer("approve", approved);
      yield* attemptOf(flow, memory);
      expect(seen).toEqual(["sent", "sent"]);
    }),
  ));

it("a DurableDeferred the workflow completed keeps its value when a signal of that name comes later", () =>
  run(
    Effect.gen(function* () {
      const Answer = DurableDeferred.make("answer", { success: Schema.String });
      const seen: Array<string> = [];
      const flow = workflow("w", options, () =>
        Effect.gen(function* () {
          const own = DurableDeferred.into(Effect.orDie(step("make", Effect.delay(Effect.succeed("own"), 5))), Answer);
          const [first] = yield* Effect.all([DurableDeferred.await(Answer), own], { concurrency: "unbounded" });
          seen.push(first);
          return (yield* humanReview("approve")).by;
        }),
      );
      const memory = makeRun(flow);
      yield* attemptOf(flow, memory);
      memory.answer("answer", { ok: true, value: "sent" });
      memory.answer("approve", approved);
      yield* attemptOf(flow, memory);
      expect(seen).toEqual(["own", "own"]);
    }),
  ));

it.each([
  ["after its answer", Effect.void, Effect.repeat(Effect.yieldNow, { times: 50 })],
  ["before it asks", Effect.sleep(15), Effect.void],
])("a branch that has a little to do %s still beats one whose answer came later, in a replay", (_, before, after) =>
  run(
    Effect.gen(function* () {
      const flow = workflow("w", options, () =>
        Effect.gen(function* () {
          const reviewed = Effect.as(Effect.andThen(before, Effect.andThen(humanReview("review"), after)), "reviewed");
          const first = yield* Effect.raceFirst(reviewed, Effect.as(sleep("deadline", "1 week"), "late"));
          yield* humanReview(`${first}-approve`);
          return first;
        }),
      );
      const memory = makeRun(flow);
      yield* attemptOf(flow, memory);
      memory.answer("review", approved);
      yield* attemptOf(flow, memory);
      expect(memory.waitingFor()).toEqual(["reviewed-approve"]);
      memory.passTime("1 week");
      memory.answer("reviewed-approve", approved);
      yield* attemptOf(flow, memory);
      expect(memory.outcome()).toEqual({ ok: true, value: "reviewed" });
    }),
  ));

/** A run whose journal holds these entries as finished, in this order. */
const runWith = (flow: AnyWorkflow, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const memory = makeRun(flow);
    const journal = memory.claim();
    for (const name of names) {
      yield* journal.startStep({ name, kind: "step" });
      yield* journal.finishStep({ name, kind: "step", outcome: { ok: true, value: name }, durationMs: 0 });
    }
    yield* journal.leave({ reason: "elsewhere", step: "z", needs: [] });
    yield* attemptOf(flow, memory);
    return memory.outcome();
  });
const kept = (name: string) => step(name, Effect.die("It is in the journal"));

it.each([
  ["one after another", ["x", "y"], Effect.andThen(kept("x"), kept("y"))],
  ["with a note between them", ["x", noteName("y", "job"), "y"], Effect.andThen(kept("x"), kept("y"))],
  ["and the loser of a race before them", ["x", "lost", "y"], Effect.andThen(Effect.raceFirst(kept("lost"), kept("x")), kept("y"))],
])("saved answers are given at once, though a time limit is running: %s", (_, names, code) =>
  run(
    Effect.gen(function* () {
      const flow = workflow("w", options, () => Effect.timeout(code, "500 millis"));
      expect(yield* runWith(flow, names)).toEqual({ ok: true, value: "y" });
    }),
  ));
