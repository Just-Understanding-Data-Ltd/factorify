/** A replay sees things end in the order the journal kept them, so the live run must see them in that order too. */
import { Deferred, Effect, Schema } from "effect";
import { DurableDeferred } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { type AnyWorkflow, humanReview, runChild, type RunJournal, sleep, step, waitForSignal, workflow } from "./index";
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

  // @spec INV-WF-002
  it.each(["signal", "timer", "child"] as const)("wins a race against a step that ends after it, live as in a replay: %s", (kind) =>
    run(
      Effect.gen(function* () {
        const taken: Array<string> = [];
        let answer = () => {};
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            const slow = step("slow", Effect.sync(() => (answer(), "slow")).pipe(Effect.delay(5)));
            const first = yield* Effect.raceFirst(waits[kind], slow);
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

it("a branch that has a little to do after its answer still beats one whose answer came later, in a replay", () =>
  run(
    Effect.gen(function* () {
      const flow = workflow("w", options, () =>
        Effect.gen(function* () {
          const reviewed = humanReview("review").pipe(Effect.andThen(Effect.promise(() => Promise.resolve("reviewed"))));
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
