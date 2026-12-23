import { Effect, Schedule, Schema } from "effect";
import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { type AnyWorkflow, humanReview, step, StepError, waitForSignal, workflow } from "./index";
import { MAX_ENTRY_VALUE_CHARS } from "./protocol";
import { memoryRun, testHost } from "./testing";

const run = Effect.runPromise;
const options = { version: 1, input: Schema.Null };
const approved = { ok: true, value: { by: "ann", automatic: false } } as const;
class Refused extends Schema.TaggedError<Refused>()("Refused", { code: Schema.Number }) {}

const makeDriver = (flow: AnyWorkflow, maxAttempts = 3) => {
  const memory = memoryRun({ workflow: flow, input: null, maxAttempts });
  const go = runWorkflow(flow, { journal: memory.claim(), host: testHost() });
  const again = Effect.suspend(() => runWorkflow(flow, { journal: memory.claim(), host: testHost() }));
  return { memory, go, again };
};

describe("effect/workflow inside a workflow", () => {
  it("runs an Activity once, and replays its value and its typed error", () =>
    run(
      Effect.gen(function* () {
        const ran: Array<string> = [];
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            const day = yield* Activity.make({
              name: "day",
              success: Schema.Date,
              execute: Effect.sync(() => {
                ran.push("day");
                return new Date(0);
              }),
            });
            yield* Activity.make({ name: "nothing", execute: Effect.sync(() => void ran.push("nothing")) });
            const code = yield* Activity.make({
              name: "refused",
              error: Refused,
              execute: Effect.suspend(() => {
                ran.push("refused");
                return new Refused({ code: 402 });
              }),
            }).pipe(
              Effect.as(0),
              Effect.catchTag("Refused", (error) => Effect.succeed(error.code)),
            );
            yield* humanReview("approve");
            return [day.getTime(), code];
          }),
        );
        const { memory, go, again } = makeDriver(flow);
        yield* go;
        expect(memory.entries().map((entry) => [entry.name, entry.outcome?.ok])).toEqual([["day", true], ["nothing", true], ["refused", false], ["approve", undefined]]);
        memory.answer("approve", approved);
        yield* again;
        expect(memory.outcome()).toEqual({ ok: true, value: [0, 402] });
        expect(ran).toEqual(["day", "nothing", "refused"]);
      }),
    ));

  it("retries an Activity on a durable schedule", () =>
    run(
      Effect.gen(function* () {
        let tries = 0;
        const flow = workflow("w", options, () =>
          Activity.make({
            name: "upload",
            success: Schema.Number,
            error: Refused,
            execute: Effect.suspend(() => {
              tries += 1;
              return tries < 3 ? new Refused({ code: tries }) : Effect.succeed(tries);
            }),
          }).pipe(Activity.retry({ schedule: Schedule.spaced("1 minute"), name: "upload" })),
        );
        const { memory, go, again } = makeDriver(flow);
        yield* go;
        expect(memory.status()).toBe("waiting");
        memory.passTime("1 minute");
        yield* again;
        memory.passTime("1 minute");
        yield* again;
        expect(memory.outcome()).toEqual({ ok: true, value: 3 });
        expect(tries).toBe(3);
      }),
    ));

  it("waits for a DurableDeferred as a signal, twice if asked, and for a short DurableClock as a timer", () =>
    run(
      Effect.gen(function* () {
        const Approval = DurableDeferred.make("approval", { success: Schema.Struct({ by: Schema.String }) });
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            yield* DurableClock.sleep({ name: "blink", duration: "5 seconds" });
            const [one, two] = yield* Effect.all([DurableDeferred.await(Approval), DurableDeferred.await(Approval)], { concurrency: 2 });
            const three = yield* DurableDeferred.await(Approval);
            return [one.by, two.by, three.by];
          }),
        );
        const { memory, go, again } = makeDriver(flow);
        yield* go;
        expect(memory.waitingFor()).toEqual(["DurableClock/blink"]);
        memory.passTime("5 seconds");
        yield* again;
        expect(memory.waitingFor()).toEqual(["approval"]);
        memory.answer("approval", { ok: true, value: { by: "ann" } });
        yield* again;
        expect(memory.outcome()).toEqual({ ok: true, value: ["ann", "ann", "ann"] });
      }),
    ));

  it("completes a DurableDeferred from inside the run, for a branch that already awaits it", () =>
    run(
      Effect.gen(function* () {
        const Ready = DurableDeferred.make("ready", { success: Schema.Number, error: Refused });
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            const [awaited] = yield* Effect.all(
              [DurableDeferred.await(Ready), DurableDeferred.into(Effect.orDie(step("make", { success: Schema.Number }, Effect.delay(Effect.succeed(7), 5))), Ready)],
              { concurrency: "unbounded" },
            );
            yield* humanReview("approve");
            return awaited;
          }),
        );
        const { memory, go, again } = makeDriver(flow);
        yield* go;
        expect(memory.waitingFor()).toEqual(["approve"]);
        memory.answer("approve", approved);
        yield* again;
        expect(memory.outcome()).toEqual({ ok: true, value: 7 });
      }),
    ));

  it("keeps no result of a deferred that is too large, and says so", () =>
    run(
      Effect.gen(function* () {
        const Ready = DurableDeferred.make("ready", { success: Schema.String });
        const { memory, go } = makeDriver(workflow("w", options, () => DurableDeferred.into(Effect.succeed("x".repeat(MAX_ENTRY_VALUE_CHARS)), Ready)));
        yield* go;
        expect(memory.entries()).toMatchObject([{ name: "ready/result", outcome: { ok: false, error: { signature: "value_too_large" } } }]);
      }),
    ));

  it("ends the run with the reason when an Activity's typed failure is too large to keep", () =>
    run(
      Effect.gen(function* () {
        const large = Activity.make({ name: "large", error: Schema.String, execute: Effect.fail("x".repeat(20_000)) });
        const { memory, go } = makeDriver(workflow("w", options, () => Effect.asVoid(large).pipe(Effect.as("done"), Effect.catch(() => Effect.succeed("caught")))));
        yield* go;
        expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "value_too_large" } });
      }),
    ));

  it("does not take a value meant for another run", () =>
    run(
      Effect.gen(function* () {
        const Answer = DurableDeferred.make("answer", { success: Schema.String });
        const other = Workflow.make("other", { payload: {}, idempotencyKey: () => "run-2" });
        const token = DurableDeferred.tokenFromExecutionId(Answer, { workflow: other, executionId: "run-2" });
        const flow = workflow("w", options, () => Effect.as(DurableDeferred.succeed(Answer, { token, value: "theirs" }), "sent"));
        const { memory, go } = makeDriver(flow);
        yield* go;
        expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "workflow_mistake" } });
      }),
    ));

  it("remembers which branch won a durable race", () =>
    run(
      Effect.gen(function* () {
        let ran = 0;
        const branch = (name: string, ms: number) =>
          Activity.make({
            name,
            success: Schema.String,
            execute: Effect.suspend(() => {
              ran += 1;
              return Effect.delay(Effect.succeed(name), ms);
            }),
          });
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            const winner = yield* Activity.raceAll("fastest", [branch("slow", 50), branch("fast", 2)]);
            yield* humanReview("approve");
            return winner;
          }),
        );
        const { memory, go, again } = makeDriver(flow);
        yield* go;
        memory.answer("approve", approved);
        yield* again;
        expect(memory.outcome()).toEqual({ ok: true, value: "fast" });
        expect(ran).toBe(2);
      }),
    ));

  it("says so when something named happens inside a step", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () =>
          Activity.make({ name: "outer", execute: Activity.make({ name: "inner", execute: Effect.void }) }).pipe(Effect.as(1)),
        );
        const { memory, go } = makeDriver(flow);
        yield* go;
        const outcome = memory.outcome();
        expect(outcome?.ok === false && outcome.error.message).toContain('"inner" is inside a step');
      }),
    ));
});

describe("compensation", () => {
  const makeFlow = (undone: Array<string>, last: Effect.Effect<number, StepError>) =>
    workflow("w", options, () =>
      Effect.gen(function* () {
        yield* step("reserve", Effect.succeed("seat")).pipe(
          Workflow.withCompensation((seat) => step("release", Effect.sync(() => (undone.push(seat), seat))).pipe(Effect.ignore)),
        );
        yield* humanReview("approve");
        return yield* step("pay", { success: Schema.Number }, last);
      }),
    );

  it("runs when the workflow fails, as steps of the run, and not when it is only put down", () =>
    run(
      Effect.gen(function* () {
        const undone: Array<string> = [];
        const { memory, go, again } = makeDriver(makeFlow(undone, new StepError({ signature: "declined", message: "no" })));
        yield* go;
        expect(undone).toEqual([]);
        memory.answer("approve", approved);
        yield* again;
        expect(undone).toEqual(["seat"]);
        expect(memory.entries().at(-1)).toMatchObject({ name: "release", outcome: { ok: true } });
        expect(memory.outcome()).toEqual({ ok: false, error: { signature: "declined", message: "no", step: "pay" } });
      }),
    ));

  // @spec INV-DISPATCH-051
  it("runs when the last try of a step was lost with its worker", () =>
    run(
      Effect.gen(function* () {
        const undone: Array<string> = [];
        const { memory, go, again } = makeDriver(makeFlow(undone, Effect.succeed(1)), 1);
        yield* go;
        memory.answer("approve", approved);
        yield* memory.claim().startStep({ name: "pay", kind: "step" });
        yield* again;
        expect(undone).toEqual(["seat"]);
        expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "worker_lost" } });
      }),
    ));

  it("does not run when the workflow succeeds", () =>
    run(
      Effect.gen(function* () {
        const undone: Array<string> = [];
        const { memory, go, again } = makeDriver(makeFlow(undone, Effect.succeed(1)));
        yield* go;
        memory.answer("approve", approved);
        yield* again;
        expect(memory.outcome()).toEqual({ ok: true, value: 1 });
        expect(undone).toEqual([]);
      }),
    ));

  it("can itself wait or be tried again", () =>
    run(
      Effect.gen(function* () {
        let tries = 0;
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            yield* step("reserve", Effect.succeed("seat")).pipe(
              Workflow.withCompensation(() =>
                step(
                  "release",
                  Effect.suspend(() => {
                    tries += 1;
                    return tries === 1 ? new StepError({ signature: "busy", message: "busy", retryable: true }) : Effect.succeed("released");
                  }),
                ).pipe(Effect.ignore, Effect.andThen(DurableClock.sleep({ name: "settle", duration: "1 hour" }))),
              ),
            );
            return yield* step("pay", new StepError({ signature: "declined", message: "no" }));
          }),
        );
        const { memory, go, again } = makeDriver(flow);
        expect(yield* go).toMatchObject({ end: "released", reason: "retry" });
        expect(yield* again).toMatchObject({ end: "released", reason: "waiting" });
        memory.passTime("1 hour");
        expect(yield* again).toEqual({ end: "finished", status: "failed" });
        expect(memory.outcome()).toMatchObject({ error: { signature: "declined" } });
        expect(tries).toBe(2);
      }),
    ));

  it("puts the run down while it waits for a signal", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () =>
          Effect.andThen(
            step("reserve", Effect.succeed("seat")).pipe(Workflow.withCompensation(() => Effect.ignore(waitForSignal("returned", Schema.String)))),
            step("pay", new StepError({ signature: "declined", message: "no" })),
          ),
        );
        const { memory, go, again } = makeDriver(flow);
        expect(yield* go).toMatchObject({ end: "released", reason: "waiting" });
        memory.answer("returned", { ok: true, value: "yes" });
        expect(yield* again).toEqual({ end: "finished", status: "failed" });
      }),
    ));

  it("does not run when the attempt is interrupted", () =>
    run(
      Effect.gen(function* () {
        const undone: Array<string> = [];
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            yield* step("reserve", Effect.succeed("seat")).pipe(Workflow.withCompensation((seat) => Effect.sync(() => void undone.push(seat))));
            return yield* step("pay", Effect.never);
          }),
        );
        const { memory, go } = makeDriver(flow);
        yield* Effect.timeoutOption(go, 150);
        expect(memory.entries().map((entry) => entry.name)).toEqual(["reserve", "pay"]);
        expect(undone).toEqual([]);
      }),
    ));

  // @spec INV-WF-093
  it.each([
    ["does not begin when the run is cancelled while a step is under way that ends well", Effect.succeed("paid"), []],
    // The workflow has then failed, so what is no step of the compensation does run.
    ["carries out no step when that step fails", new StepError({ signature: "declined", message: "no" }), ["begun"]],
  ] as const)(
    "%s",
    (_, end, expected) =>
      run(
        Effect.gen(function* () {
          const undone: Array<string> = [];
          const release = (seat: string) => Effect.andThen(Effect.sync(() => undone.push("begun")), step("release", Effect.sync(() => (undone.push(seat), seat)))).pipe(Effect.ignore);
          const flow = workflow("w", options, () =>
            Effect.gen(function* () {
              yield* step("reserve", Effect.succeed("seat")).pipe(Workflow.withCompensation(release));
              yield* step("pay", Effect.andThen(Effect.sync(memory.requestCancel), end));
              return yield* step("send", Effect.succeed("sent"));
            }),
          );
          const { memory, go } = makeDriver(flow);
          expect(yield* go).toEqual({ end: "cancelled" });
          expect(memory.entries().map(({ name }) => name)).toEqual(["reserve", "pay"]);
          expect(undone).toEqual(expected);
        }),
      ),
  );
});
