/** Workflows as somebody has them who never heard of Factorify: their code is only Effect's, and goes into a factory as it is. */
import { Context, DateTime, Duration, Effect, Fiber, Layer, Schedule, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { defineFactory } from "./index";
import { testFactory } from "./testing";

const timed = <A, E>(test: Effect.Effect<A, E>) => Effect.runPromise(Effect.provide(test, TestClock.layer()));

// Theirs.

class Mailbox extends Context.Service<Mailbox, { readonly send: (text: string) => Effect.Effect<void> }>()("@factorify/sdk/existing-workflow.test/Mailbox") {}

class SendFailed extends Schema.TaggedError<SendFailed>()("SendFailed", { message: Schema.String }) {}

const Welcome = Workflow.make("Welcome Email", {
  payload: { id: Schema.String, to: Schema.String },
  success: Schema.Struct({ sentAt: Schema.DateTimeUtc, answer: Schema.String }),
  error: SendFailed,
  idempotencyKey: ({ id, to }) => `${id}:${to}`,
});
const Answered = DurableDeferred.make("Customer Answered", { success: Schema.String });

const Invoice = Workflow.make("Invoice", { payload: { id: Schema.String }, success: Schema.Int, idempotencyKey: ({ id }) => id });

const WelcomeLive = Welcome.toLayer(
  Effect.fn(function* ({ id, to }, executionId) {
    const mailbox = yield* Mailbox;
    yield* Activity.make({
      name: "Send Email",
      error: SendFailed,
      execute: Effect.gen(function* () {
        const attempt = yield* Activity.CurrentAttempt;
        if (attempt < 3) return yield* new SendFailed({ message: `Attempt ${attempt} of ${executionId}` });
        yield* mailbox.send(`Welcome, ${to}`);
      }),
    }).pipe(
      Activity.retry({ schedule: Schedule.spaced("1 minute") }),
      Welcome.withCompensation(Effect.fnUntraced(function* () {
        yield* mailbox.send(`Sorry, ${to}`);
      })),
    );

    const sentAt = yield* Activity.make({
      name: "Wait For Delivery",
      success: Schema.DateTimeUtc,
      execute: Effect.andThen(DurableClock.sleep({ name: "Some sleep", duration: "10 seconds", inMemoryThreshold: Duration.zero }), DateTime.now),
    });

    const totals = yield* Activity.make({
      name: "Invoices",
      success: Schema.Array(Schema.Int),
      execute: Effect.forEach([1, 2], (nth) => Invoice.execute({ id: `${id}-${nth}` }), { concurrency: "unbounded" }),
    });

    const answer = yield* DurableDeferred.await(Answered);
    if (answer === "stop") return yield* new SendFailed({ message: `Not wanted, for ${totals.length} invoices` });
    return { sentAt, answer: `${answer}, ${totals.join(" and ")}` };
  }),
);

const InvoiceLive = Invoice.toLayer(({ id }) => Effect.succeed(id.endsWith("1") ? 20 : 30));

/** Their test, with Effect's own engine and clock. */
const inEffectsEngine = Effect.fn(function* (answer: string) {
  const sent: Array<string> = [];
  const mailbox = Layer.succeed(Mailbox, { send: (text) => Effect.sync(() => void sent.push(text)) });
  const services = yield* Layer.build(Layer.mergeAll(Layer.provide(WelcomeLive, mailbox), InvoiceLive).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)));
  const payload = { id: "7", to: "ann@example.com" };
  const exit = yield* Effect.gen(function* () {
    const running = yield* Effect.forkChild(Effect.exit(Welcome.execute(payload)));
    const executionId = yield* Welcome.executionId(payload);
    yield* DurableDeferred.succeed(Answered, { token: DurableDeferred.tokenFromExecutionId(Answered, { workflow: Welcome, executionId }), value: answer });
    // From one timer to the next: the code sets each when the one before has rung.
    while (running.pollUnsafe() === undefined) yield* TestClock.adjust("1 second");
    return yield* Fiber.join(running);
  }).pipe(Effect.provide(services));
  return { exit, sent };
}, Effect.scoped);

// Ours.

const untilTheAnswer = Effect.gen(function* () {
  const sent: Array<string> = [];
  const mailbox = Layer.succeed(Mailbox, { send: (text) => Effect.sync(() => void sent.push(text)) });
  const factory = defineFactory({ id: "welcome", workflow: Welcome, layer: Layer.provide(WelcomeLive, mailbox) });
  const test = yield* testFactory(factory, { input: { id: "7", to: "ann@example.com" } });
  // Children that start side by side have no order.
  const waited = [test.state()];
  waited.push(yield* test.passTime("1 minute"));
  waited.push(yield* test.passTime("1 minute"));
  waited.push(yield* test.passTime("10 seconds"));
  yield* test.finishChild("Invoices##Invoice/7-1", 20);
  waited.push(yield* test.finishChild("Invoices##Invoice/7-2", 30));
  return { test, sent, waited: waited.map((state) => ("waitingFor" in state ? [...state.waitingFor].sort() : state)) };
});

describe("a workflow of Effect's that is given to a factory as it is", () => {
  // @spec INV-WF-163
  it("tries again, sleeps, waits within an activity for a clock and for children, takes a signal, and ends as in Effect's own engine", () =>
    timed(
      Effect.gen(function* () {
        const { test, sent, waited } = yield* untilTheAnswer;
        expect(waited).toEqual([
          ["DurableClock/Activity.retry/Send Email/1"],
          ["DurableClock/Activity.retry/Send Email/2"],
          ["Wait For Delivery##DurableClock/Some sleep"],
          ["Invoices##Invoice/7-1", "Invoices##Invoice/7-2"],
          ["Customer Answered"],
        ]);
        // Two minutes between the tries, and the ten seconds of the delivery: Effect's own clock has moved with the run.
        const sentAt = DateTime.makeUnsafe("1970-01-01T00:02:10Z");
        expect(yield* test.signal("Customer Answered", "thanks")).toEqual({ status: "finished", value: { sentAt, answer: "thanks, 20 and 30" } });
        expect(sent).toEqual(["Welcome, ann@example.com"]);
        const theirs = yield* inEffectsEngine("thanks");
        expect(theirs).toMatchObject({ exit: { _tag: "Success", value: { answer: "thanks, 20 and 30" } }, sent });
      }),
    ));

  // @spec INV-WF-163
  it("undoes what it did when it fails, and fails with its own error, as in Effect's own engine", () =>
    timed(
      Effect.gen(function* () {
        const { test, sent } = yield* untilTheAnswer;
        const failure = { _tag: "SendFailed", message: "Not wanted, for 2 invoices" };
        expect(yield* test.signal("Customer Answered", "stop")).toMatchObject({ status: "failed", error: { signature: "SendFailed", failure } });
        expect(sent).toEqual(["Welcome, ann@example.com", "Sorry, ann@example.com"]);
        const theirs = yield* inEffectsEngine("stop");
        expect(theirs).toMatchObject({ exit: { _tag: "Failure", cause: { reasons: [{ _tag: "Fail", error: failure }] } }, sent });
      }),
    ));
});
