/** Workflows as somebody has them who never heard of Factorify: their code is only Effect's, and goes into a factory as it is. */
import { Context, DateTime, Duration, Effect, Layer, Schedule, Schema } from "effect";
import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { defineFactory } from "./index";
import { testFactory } from "./testing";

const run = Effect.runPromise;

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

// Ours.

const untilTheAnswer = Effect.gen(function* () {
  const sent: Array<string> = [];
  const mailbox = Layer.succeed(Mailbox, { send: (text) => Effect.sync(() => void sent.push(text)) });
  const factory = defineFactory({ id: "welcome", workflow: Welcome, layer: Layer.provide(WelcomeLive, mailbox) });
  const test = yield* testFactory(factory, { input: { id: "7", to: "ann@example.com" } });
  const waited = [test.state()];
  waited.push(yield* test.passTime("1 minute"));
  waited.push(yield* test.passTime("1 minute"));
  waited.push(yield* test.passTime("10 seconds"));
  yield* test.finishChild("Invoices##Invoice/7-1", 20);
  waited.push(yield* test.finishChild("Invoices##Invoice/7-2", 30));
  return { test, sent, waited: waited.map((state) => ("waitingFor" in state ? state.waitingFor : state)) };
});

describe("a workflow of Effect's that is given to a factory as it is", () => {
  // @spec INV-WF-163
  it("tries again, sleeps, waits within an activity for a clock and for children, and takes a signal", () =>
    run(
      Effect.gen(function* () {
        const { test, sent, waited } = yield* untilTheAnswer;
        expect(waited).toEqual([
          ["DurableClock/Activity.retry/Send Email/1"],
          ["DurableClock/Activity.retry/Send Email/2"],
          ["Wait For Delivery##DurableClock/Some sleep"],
          ["Invoices##Invoice/7-1", "Invoices##Invoice/7-2"],
          ["Customer Answered"],
        ]);
        expect(yield* test.signal("Customer Answered", "thanks")).toMatchObject({ status: "finished", value: { answer: "thanks, 20 and 30" } });
        expect(sent).toEqual(["Welcome, ann@example.com"]);
      }),
    ));

  // @spec INV-WF-163
  it("undoes what it did when it fails, and fails with its own error", () =>
    run(
      Effect.gen(function* () {
        const { test, sent } = yield* untilTheAnswer;
        expect(yield* test.signal("Customer Answered", "stop")).toMatchObject({
          status: "failed",
          error: { signature: "SendFailed", failure: { _tag: "SendFailed", message: "Not wanted, for 2 invoices" } },
        });
        expect(sent).toEqual(["Welcome, ann@example.com", "Sorry, ann@example.com"]);
      }),
    ));
});
