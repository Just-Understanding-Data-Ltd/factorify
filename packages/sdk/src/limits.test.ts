/** What stops a run that would otherwise go on for ever. */
import { Deferred, Duration, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { type AnyWorkflow, generate, judge, step, StepContext, type StepHost, workflow } from "./index";
import { type MemoryRun, memoryRun, type MemoryRunOptions, testHost } from "./testing";

const options = { version: 1, input: Schema.Null };
const makeRun = (flow: AnyWorkflow, more: Partial<MemoryRunOptions> = {}) => memoryRun({ workflow: flow, input: null, ...more });
const attemptOf = (flow: AnyWorkflow, memory: MemoryRun, host: StepHost = testHost()) => runWorkflow(flow, { journal: memory.claim(), host });
/** With a clock that only the test moves. */
const timed = <A, E>(test: Effect.Effect<A, E>) => Effect.runPromise(Effect.provide(test, TestClock.layer()));
/** The engine looks around in real time. */
const settle = TestClock.withLive(Effect.sleep(20));
const until = (isSo: () => boolean): Effect.Effect<void> => Effect.suspend(() => (isSo() ? Effect.void : Effect.andThen(settle, until(isSo))));

/** A handler that costs something and never ends, and how often it began. */
const hanging = () => {
  let begun = 0;
  const handler = StepContext.use(({ addCost }) => Effect.andThen(Effect.sync(() => (begun += 1)), Effect.andThen(addCost({ millicents: 7, providerId: "p" }), Effect.never)));
  return { handler, begun: () => begun };
};

describe("a step that does not end", () => {
  // @spec INV-WF-080
  it("is stopped after its timeout and tried again, and after the last try the workflow can catch it", () =>
    timed(
      Effect.gen(function* () {
        const { handler, begun } = hanging();
        const flow = workflow("w", options, () =>
          step("call", { timeout: "1 minute" }, handler).pipe(Effect.catchTag("StepFailed", ({ signature, message }) => Effect.succeed(`${signature}: ${message}`))),
        );
        const memory = makeRun(flow, { maxAttempts: 2 });
        const attempt = Effect.gen(function* () {
          const before = begun();
          const running = yield* Effect.forkChild(attemptOf(flow, memory));
          yield* until(() => begun() > before);
          yield* TestClock.adjust("59 seconds");
          yield* settle;
          expect(running.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("1 second");
          return yield* Fiber.join(running);
        });
        expect(yield* attempt).toEqual({ end: "released", reason: "retry", status: "queued" });
        expect(yield* attempt).toEqual({ end: "finished", status: "completed" });
        expect(memory.outcome()).toEqual({ ok: true, value: "step_timeout: It had not ended after 1m, the most it may take" });
        expect(memory.entries()).toMatchObject([{ name: "call", costMillicents: 14, outcome: { ok: false } }]);
      }),
    ));

  // @spec INV-WF-080
  it("may take 24 hours when it says nothing", () =>
    timed(
      Effect.gen(function* () {
        const { handler, begun } = hanging();
        const flow = workflow("w", options, () => step("call", handler));
        const memory = makeRun(flow, { maxAttempts: 1 });
        const running = yield* Effect.forkChild(attemptOf(flow, memory));
        yield* until(() => begun() === 1);
        yield* TestClock.adjust(Duration.subtract(Duration.hours(24), Duration.seconds(1)));
        yield* settle;
        expect(running.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(running);
        expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "step_timeout" } });
      }),
    ));

  // @spec INV-WF-080
  it("has its whole timeout from when it got room", () =>
    timed(
      Effect.gen(function* () {
        const room = yield* Deferred.make<void>();
        let [asked, begun] = [false, false];
        const film = Effect.andThen(Effect.sync(() => (begun = true)), Effect.as(Effect.sleep("50 seconds"), "done"));
        const flow = workflow("w", options, () => step("call", { timeout: "1 minute" }, film));
        const memory = makeRun(flow);
        const host = testHost({ takeRoom: () => Effect.andThen(Effect.sync(() => (asked = true)), Effect.as(Deferred.await(room), "taken" as const)) });
        const running = yield* Effect.forkChild(attemptOf(flow, memory, host));
        yield* until(() => asked);
        yield* TestClock.adjust("5 minutes");
        yield* Deferred.succeed(room, undefined);
        yield* until(() => begun);
        yield* TestClock.adjust("50 seconds");
        yield* Fiber.join(running);
        expect(memory.outcome()).toEqual({ ok: true, value: "done" });
      }),
    ));

  // @spec INV-WF-080
  it("can be a judge or a call to a media model as well", () =>
    timed(
      Effect.gen(function* () {
        const timeout = "1 minute";
        let begun = 0;
        const hangs = Effect.andThen(Effect.sync(() => (begun += 1)), Effect.never);
        for (const [index, endless] of [
          Effect.asVoid(judge("judge", { timeout, handler: hangs })),
          Effect.asVoid(generate("speech", { timeout, kind: "audio", model: "elevenlabs/any", prompt: "Tides" })),
        ].entries()) {
          const flow = workflow("w", options, () => Effect.as(endless, 1));
          const memory = makeRun(flow, { maxAttempts: 1 });
          const running = yield* Effect.forkChild(attemptOf(flow, memory, testHost({ media: () => hangs })));
          yield* until(() => begun === index + 1);
          yield* TestClock.adjust(timeout);
          yield* Fiber.join(running);
          expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "step_timeout" } });
        }
      }),
    ));
});
