/** What stops a run that would otherwise go on for ever. */
import { Deferred, Duration, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Workflow } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { agent, type AnyWorkflow, askAgent, command, generate, humanReview, judge, sleep, step, StepContext, StepError, type StepFailed, type StepHost, workflow, type WorkflowServices } from "./index";
import { MAX_LIVE_ENTRIES } from "./protocol";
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
  it("can be a question to an agent, a judge or a call to a media model as well", () =>
    timed(
      Effect.gen(function* () {
        const timeout = "1 minute";
        let begun = 0;
        const hangs = Effect.andThen(Effect.sync(() => (begun += 1)), Effect.never);
        for (const [index, { endless, grace }] of [
          // What is asked has the same limit and says how that ends, so it gets a little longer.
          { endless: Effect.asVoid(agent("ask", { timeout, model: "sonnet", prompt: "Tides" })), grace: 300 },
          { endless: Effect.asVoid(judge("judge", { timeout, handler: hangs })), grace: 0 },
          { endless: Effect.asVoid(generate("speech", { timeout, kind: "audio", model: "elevenlabs/any", prompt: "Tides" })), grace: 300 },
        ].entries()) {
          const flow = workflow("w", options, () => Effect.as(endless, 1));
          const memory = makeRun(flow, { maxAttempts: 1 });
          const running = yield* Effect.forkChild(attemptOf(flow, memory, testHost({ agent: () => hangs, media: () => hangs })));
          yield* until(() => begun === index + 1);
          yield* TestClock.adjust(Duration.seconds(59 + grace));
          yield* settle;
          expect(running.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("1 second");
          yield* Fiber.join(running);
          expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "step_timeout" } });
        }
      }),
    ));
});

describe("a step that says how long it may take", () => {
  // @spec INV-WF-080
  it("gives an agent and a command that time too, and not the 15 minutes and the hour that they have by themselves", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const limits: Array<number | undefined> = [];
        const host = testHost({
          agent: ({ timeoutSec }) => (limits.push(timeoutSec), "facts"),
          command: ({ timeoutSec }) => (limits.push(timeoutSec), "film"),
        });
        const flow = workflow("w", options, () =>
          Effect.as(Effect.andThen(agent("research", { timeout: "2 hours", model: "sonnet", prompt: "Tides" }), step("render", { timeout: "6 hours" }, command(["./render.sh"]))), "done"),
        );
        yield* attemptOf(flow, makeRun(flow), host);
        // The command is stopped with its step, so its own limit comes after that.
        expect(limits).toEqual([7_200, 21_900]);
      }),
    ));

  // @spec INV-WF-080
  it("keeps an answer that is there in time, however long the control plane takes to store it", () =>
    timed(
      Effect.gen(function* () {
        let begun = false;
        const host = testHost({ agent: () => Effect.andThen(Effect.sync(() => (begun = true)), Effect.as(Effect.sleep("4 minutes"), "facts")) });
        const flow = workflow("w", options, () => agent("research", { timeout: "1 minute", model: "sonnet", prompt: "Tides" }));
        const memory = makeRun(flow);
        const running = yield* Effect.forkChild(attemptOf(flow, memory, host));
        yield* until(() => begun);
        yield* TestClock.adjust("4 minutes");
        yield* Fiber.join(running);
        expect(memory.outcome()).toMatchObject({ ok: true });
      }),
    ));

  // @spec INV-WF-080
  it("gives each call what is left of that time, or the call's own limit when that is shorter, and starts none when nothing is left", () =>
    timed(
      Effect.gen(function* () {
        const limits: Array<number | undefined> = [];
        /** Takes as long as its prompt or its program says. */
        const work = (timeoutSec: number | undefined, duration: string) =>
          Effect.andThen(Effect.sync(() => limits.push(timeoutSec)), Effect.as(Effect.sleep(Duration.seconds(Number(duration))), "done"));
        const host = testHost({
          agent: ({ prompt, timeoutSec }) => work(timeoutSec, prompt),
          command: ({ command: [seconds], timeoutSec }) => work(timeoutSec, seconds),
        });
        const calls = Effect.gen(function* () {
          yield* command(["20"], { timeoutSec: 30 });
          yield* askAgent({ model: "sonnet", prompt: "25", timeoutSec: 600 });
          yield* askAgent({ model: "sonnet", prompt: "20" });
          return yield* command(["1"]);
        });
        const flow = workflow("w", options, () => step("calls", { needs: ["agent"], timeout: "1 minute" }, calls));
        const memory = makeRun(flow, { maxAttempts: 1 });
        const running = yield* Effect.forkChild(attemptOf(flow, memory, host));
        for (const [count, seconds] of [[1, 20], [2, 25], [3, 20]] as const) {
          yield* until(() => limits.length === count);
          yield* TestClock.adjust(Duration.seconds(seconds));
        }
        yield* Fiber.join(running);
        expect(limits).toEqual([30, 40, 15]);
        expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "step_timeout" } });
      }),
    ));

  // @spec INV-WF-080
  it("stops a command with the step, which is tried again, unless the command has a limit of its own or pays somebody", () =>
    timed(
      Effect.gen(function* () {
        let begun = 0;
        const host = testHost({
          command: ({ timeoutSec = 3600 }) =>
            Effect.andThen(Effect.sync(() => (begun += 1)), Effect.andThen(Effect.sleep(Duration.seconds(timeoutSec)), new StepError({ signature: "command_timeout", message: "It was stopped" }))),
        });
        const again = { end: "released", reason: "retry", status: "queued" };
        const final = { end: "finished", status: "failed" };
        for (const [index, [own, seconds, end]] of ([[{}, 60, again], [{ timeoutSec: 90 }, 60, again], [{ timeoutSec: 20 }, 20, final], [{ spends: "voice-shop" }, 60, final]] as const).entries()) {
          const flow = workflow("w", options, () => step("render", { timeout: "1 minute" }, command(["./render.sh"], own)));
          const running = yield* Effect.forkChild(attemptOf(flow, makeRun(flow), host));
          yield* until(() => begun === index + 1);
          yield* TestClock.adjust(Duration.seconds(seconds - 1));
          yield* settle;
          expect(running.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("1 second");
          expect(yield* Fiber.join(running)).toEqual(end);
        }
      }),
    ));

  // @spec INV-WF-080
  it("leaves a call its own limit when the step names no timeout, up to the 24 hours that the step may take, and names none that a timer cannot hold", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const limits: Array<number | undefined> = [];
        const host = testHost({ command: ({ timeoutSec }) => (limits.push(timeoutSec), "done") });
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            yield* step("plain", command(["./a"]));
            yield* step("own", command(["./b"], { timeoutSec: 5 }));
            yield* step("longer", command(["./buy"], { spends: "voice-shop", timeoutSec: 30 * 3600 }));
            return yield* step("month", { timeout: "30 days" }, command(["./c"]));
          }),
        );
        yield* attemptOf(flow, makeRun(flow), host);
        expect(limits).toEqual([undefined, 5, 86_400, 2_000_000]);
      }),
    ));
});

// The engine looks around once a second here, in real time.
describe("a workflow that waits for something that never comes", { timeout: 30_000 }, () => {
  type Code = Effect.Effect<void, StepFailed, WorkflowServices>;
  const draft = step("draft", Effect.succeed("done"));
  /** Start an attempt, and go on once it has saved its first step and waits. */
  const begin = Effect.fnUntraced(function* (code: Code, host?: StepHost) {
    const flow = workflow("w", options, () => Effect.andThen(draft, Effect.as(code, "done")));
    const memory = makeRun(flow);
    const running = yield* Effect.forkChild(attemptOf(flow, memory, host));
    yield* until(() => memory.entries()[0]?.outcome !== undefined);
    yield* settle;
    return { memory, running };
  });
  /** Long enough for the engine to look around. */
  const looked = TestClock.withLive(Effect.sleep(1100));

  // @spec INV-WF-083
  it.each<[string, Code, Duration.Input, Duration.Input]>([
    ["a minute when all of its code is blocked", Effect.never, "59 seconds", "1 second"],
    ["a minute when nobody completes its deferred", Effect.flatMap(Deferred.make<void>(), Deferred.await), "59 seconds", "1 second"],
    ["an hour when something outside may still answer", Effect.promise(() => new Promise<void>(() => undefined)), "59 minutes", "1 minute"],
  ])("fails after %s, and names the entry that finished last", (_, code, before, rest) =>
    timed(
      Effect.gen(function* () {
        const { memory, running } = yield* begin(code);
        yield* TestClock.adjust(before);
        yield* looked;
        expect(running.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(rest);
        expect(yield* Fiber.join(running)).toEqual({ end: "finished", status: "failed" });
        const outcome = memory.outcome();
        expect(outcome).toMatchObject({ ok: false, error: { signature: "workflow_stuck" } });
        expect(outcome?.ok === false && outcome.error.message).toMatch(/after "draft".*waitForSignal/);
      }),
    ),
  );

  // @spec INV-WF-083
  it("names the last entry it came to when it is stuck in a replay, and not what its run did after that", () =>
    timed(
      Effect.gen(function* () {
        const film = step("film", Effect.succeed("film"));
        const make = (code: Code) => workflow("w", options, () => Effect.as(Effect.all([draft, code, film, humanReview("approve")]), "done"));
        const memory = makeRun(make(Effect.void));
        yield* attemptOf(make(Effect.void), memory);
        memory.answer("approve", { ok: true, value: { by: "ann", automatic: false } });
        const running = yield* Effect.forkChild(attemptOf(make(Effect.never), memory));
        yield* looked;
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(running);
        const outcome = memory.outcome();
        expect(outcome?.ok === false && outcome.error.message).toContain('a minute after "draft"');
      }),
    ));

  // @spec INV-WF-083
  it("undoes what it had done", () =>
    timed(
      Effect.gen(function* () {
        const undo = Workflow.withCompensation(() => Effect.ignore(step("release", Effect.succeed("released"))));
        const { memory, running } = yield* begin(Effect.andThen(undo(step("reserve", Effect.succeed("reserved"))), Effect.never));
        yield* until(() => memory.entries()[1]?.outcome !== undefined);
        yield* settle;
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(running);
        expect(memory.entries().map(({ name }) => name)).toEqual(["draft", "reserve", "release"]);
        expect(memory.status()).toBe("failed");
      }),
    ));

  // @spec INV-WF-083
  it("is left alone while a step is under way or waits for room, and has its time again after each", () =>
    timed(
      Effect.gen(function* () {
        const [gate, room, film, last] = yield* Effect.all([Deferred.make<void>(), Deferred.make<void>(), Deferred.make<void>(), Deferred.make<void>()]);
        const host = testHost({
          takeRoom: (needs) => Effect.as(needs.length > 0 ? Deferred.await(room) : Effect.void, "taken" as const),
        });
        const { memory, running } = yield* begin(
          Effect.gen(function* () {
            yield* Deferred.await(gate);
            yield* step("film", { needs: ["gpu"] }, Effect.as(Deferred.await(film), "film"));
            yield* Deferred.await(last);
          }),
          host,
        );
        yield* TestClock.adjust("40 seconds");
        yield* Deferred.succeed(gate, undefined);
        for (const next of [room, film]) {
          yield* TestClock.adjust("3 hours");
          yield* looked;
          expect(running.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(next, undefined);
          yield* settle;
        }
        yield* TestClock.adjust("40 seconds");
        yield* looked;
        yield* Deferred.succeed(last, undefined);
        yield* Fiber.join(running);
        expect(memory.outcome()).toEqual({ ok: true, value: "done" });
      }),
    ));

  // @spec INV-WF-083
  it("has its time again after each saved answer of a replay, as it had when the step ran", () =>
    timed(
      Effect.gen(function* () {
        const pause = Effect.sleep("40 seconds");
        const flow = workflow("w", options, () => Effect.as(Effect.all([draft, pause, step("film", Effect.succeed("film")), pause, humanReview("approve")]), "done"));
        const memory = makeRun(flow);
        const attempt = (between: Effect.Effect<void>) =>
          Effect.gen(function* () {
            const running = yield* Effect.forkChild(attemptOf(flow, memory));
            for (let n = 0; n < 4; n += 1) {
              yield* between;
              yield* TestClock.adjust("20 seconds");
            }
            return yield* Fiber.join(running);
          });
        expect(yield* attempt(settle)).toMatchObject({ end: "released", reason: "waiting" });
        memory.answer("approve", { ok: true, value: { by: "ann", automatic: false } });
        yield* attempt(looked);
        expect(memory.outcome()).toEqual({ ok: true, value: "done" });
      }),
    ));

  // Nobody is asked for the review, nor hears of the timer, before the attempt has ended.
  // @spec INV-WF-083
  it.each<[string, Code]>([
    ["a review", Effect.asVoid(humanReview("approve"))],
    ["a timer", sleep("nap", "10 minutes")],
  ])("fails after an hour as well when it waits for %s beside a call of its own", (_, wait) =>
    timed(
      Effect.gen(function* () {
        const { memory, running } = yield* begin(Effect.raceFirst(wait, Effect.promise(() => new Promise<void>(() => undefined))));
        yield* until(() => memory.entries().length === 2);
        yield* settle;
        yield* TestClock.adjust("59 minutes");
        yield* looked;
        expect(running.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 minute");
        yield* looked;
        expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "workflow_stuck" } });
        yield* Fiber.interrupt(running);
      }),
    ));
});

// @spec INV-WF-084
it("a workflow whose journal is full is refused, and its compensations start no step either", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const undone: Array<string> = [];
      const undo = Workflow.withCompensation(() => Effect.ignore(step("release", Effect.sync(() => (undone.push("release"), "released")))));
      const loop = Effect.forever(Effect.suspend(() => step(`look-${(n += 1)}`, Effect.succeed("not yet"))));
      let n = 0;
      const flow = workflow("w", options, () => Effect.andThen(undo(step("reserve", Effect.succeed("reserved"))), loop));
      const memory = makeRun(flow);
      const { reason, message } = yield* Effect.flip(attemptOf(flow, memory));
      expect(reason).toBe("refused");
      expect(message).toContain(String(MAX_LIVE_ENTRIES));
      expect([undone, memory.entries().length]).toEqual([[], MAX_LIVE_ENTRIES]);
    }),
  ), 30_000);
