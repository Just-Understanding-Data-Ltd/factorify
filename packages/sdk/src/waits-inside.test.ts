/** An Activity that waits while it is under way, as Effect lets it: for a clock or for other workflows. */
import { Deferred, Effect, Schema } from "effect";
import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { type AnyWorkflow, defineFactory, humanReview, workflow } from "./index";
import { inStep, StepContext } from "./runtime";
import { memoryRun, testFactory, testHost } from "./testing";

const run = Effect.runPromise;
const options = { version: 1, input: Schema.Null };
const approved = { ok: true, value: { by: "ann", automatic: false } } as const;

const makeDriver = (flow: AnyWorkflow) => {
  const memory = memoryRun({ workflow: flow, input: null });
  const go = Effect.suspend(() => runWorkflow(flow, { journal: memory.claim(), host: testHost() }));
  return { memory, go };
};
const shownOf = ({ entries }: ReturnType<typeof memoryRun>) => entries().map(({ name, kind, outcome }) => [name, kind, outcome?.ok]);

class Refused extends Schema.TaggedError<Refused>()("Refused", { code: Schema.Number }) {}
const Child = Workflow.make("Child", { payload: { id: Schema.String }, success: Schema.String, error: Refused, idempotencyKey: ({ id }) => id });

const nap = (duration: `${number} seconds`) => DurableClock.sleep({ name: "nap", duration });

describe("an Activity that waits while it is under way", () => {
  // @spec INV-WF-162
  it("is put down for a clock, and done again from its start once that has rung", () =>
    run(
      Effect.gen(function* () {
        const did: Array<string> = [];
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            const value = yield* Activity.make({
              name: "poll",
              success: Schema.String,
              execute: Effect.gen(function* () {
                did.push("asked");
                yield* nap("30 seconds");
                did.push("answered");
                return "ready";
              }),
            });
            yield* humanReview("approve");
            yield* Activity.make({ name: "publish", execute: Effect.sync(() => void did.push("published")) });
            return value;
          }),
        );
        const { memory, go } = makeDriver(flow);
        yield* go;
        expect([memory.status(), memory.waitingFor(), did]).toEqual(["waiting", ["poll##DurableClock/nap"], ["asked"]]);
        memory.passTime("30 seconds");
        yield* go;
        expect([memory.waitingFor(), did]).toEqual([["approve"], ["asked", "asked", "answered"]]);
        memory.answer("approve", approved);
        yield* go;
        expect(memory.outcome()).toEqual({ ok: true, value: "ready" });
        expect(did).toEqual(["asked", "asked", "answered", "published"]);
        expect(shownOf(memory)).toEqual([
          ["poll", "step", true],
          ["poll##DurableClock/nap", "timer", true],
          ["approve", "review", true],
          ["publish", "step", true],
        ]);
        // On a replay nobody asks for the clock of an Activity that has ended, and that is no other way.
        expect(memory.diverged()).toEqual([]);
      }),
    ));

  // @spec INV-WF-162
  it("has all the children under way that it asks for side by side, and is given what they made", () =>
    run(
      Effect.gen(function* () {
        let runs = 0;
        const Parent = Workflow.make("Parent", { payload: { id: Schema.String }, success: Schema.Array(Schema.String), error: Refused, idempotencyKey: ({ id }) => id });
        const factory = defineFactory({
          workflow: Parent,
          layer: Parent.toLayer(({ id }) =>
            Activity.make({
              name: "children",
              success: Schema.Array(Schema.String),
              error: Refused,
              execute: Effect.suspend(() => {
                runs += 1;
                return Effect.forEach([1, 2, 3], (nth) => Child.execute({ id: `${id}-${nth}` }), { concurrency: 2 });
              }),
            }),
          ),
        });
        const parent = yield* testFactory(factory, { input: { id: "a" } });
        expect([parent.state(), runs]).toEqual([{ status: "waiting", waitingFor: ["children##Child/a-1", "children##Child/a-2"] }, 1]);
        yield* parent.finishChild("children##Child/a-2", "two");
        // The next one takes the place of the one that ended.
        expect(parent.state()).toEqual({ status: "waiting", waitingFor: ["children##Child/a-1", "children##Child/a-3"] });
        yield* parent.finishChild("children##Child/a-1", "one");
        expect(parent.state()).toEqual({ status: "waiting", waitingFor: ["children##Child/a-3"] });
        yield* parent.finishChild("children##Child/a-3", "three");
        expect(parent.state()).toEqual({ status: "finished", value: ["one", "two", "three"] });
      }),
    ));

  // @spec INV-WF-162
  it("calls a child by its execution id when its key leaves the two no name", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () => Activity.make({ name: "a-step-with-a-name", success: Schema.String, error: Refused, execute: Child.execute({ id: "k".repeat(110) }) }).pipe(Effect.orDie));
        const { memory, go } = makeDriver(flow);
        yield* go;
        expect(memory.waitingFor()).toEqual([expect.stringMatching(/^a-step-with-a-name##Child\/[0-9a-f]{32}$/)]);
      }),
    ));

  // @spec INV-WF-162
  it("goes on with what is quicker than the clock that it races", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () =>
          Activity.make({ name: "fetch", success: Schema.String, execute: Effect.race(Effect.delay(Effect.succeed("page"), 20), Effect.as(nap("60 seconds"), "late")) }),
        );
        const { memory, go } = makeDriver(flow);
        yield* go;
        expect(memory.outcome()).toEqual({ ok: true, value: "page" });
      }),
    ));

  // @spec INV-WF-162
  it("lets the first of several win a race by its clock", () =>
    run(
      Effect.gen(function* () {
        const did: Array<string> = [];
        const napping = (name: string, duration: Parameters<typeof nap>[0]) =>
          Activity.make({ name, success: Schema.String, execute: Effect.as(Effect.andThen(nap(duration), Effect.sync(() => did.push(name))), name) });
        const flow = workflow("w", options, () => Activity.raceAll("naps", [napping("slow", "20 seconds"), napping("quick", "10 seconds")]));
        const { memory, go } = makeDriver(flow);
        yield* go;
        expect(memory.waitingFor()).toEqual(["slow##DurableClock/nap", "quick##DurableClock/nap"]);
        memory.passTime("10 seconds");
        yield* go;
        expect([memory.outcome(), did]).toEqual([{ ok: true, value: "quick" }, ["quick"]]);
      }),
    ));

  // @spec INV-WF-162
  it("is done again in the same attempt when its wait ends while another is under way, and what it cost counts once", () =>
    run(
      Effect.gen(function* () {
        const started: Array<boolean> = [];
        const rung = yield* Deferred.make<void>();
        const flow = workflow("w", options, () =>
          Effect.all(
            [
              Activity.make({
                name: "poll",
                execute: inStep(
                  Effect.gen(function* () {
                    const { startedBefore, addCost } = yield* StepContext;
                    started.push(startedBefore);
                    yield* addCost({ millicents: 5 });
                    yield* nap("30 seconds");
                    yield* Deferred.succeed(rung, undefined);
                  }),
                ),
              }),
              // It ends only after the other has, so that one cannot have waited for another attempt.
              Activity.make({
                name: "render",
                execute: Effect.gen(function* () {
                  yield* Effect.sleep(50);
                  memory.passTime("30 seconds");
                }),
              }).pipe(Effect.andThen(Activity.make({ name: "wait", execute: Deferred.await(rung) }))),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.as(null)),
        );
        const { memory, go } = makeDriver(flow);
        yield* go;
        expect(memory.status()).toBe("completed");
        expect(started).toEqual([false, true]);
        expect(memory.entries().map(({ name, attempt, costMillicents }) => [name, attempt, costMillicents])).toEqual([
          ["poll", 1, 10],
          ["poll##DurableClock/nap", 1, 0],
          ["render", 1, 0],
          ["wait", 1, 0],
        ]);
      }),
    ));

  // @spec INV-WF-162
  it("waits anew when a person sends the run back to it", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            yield* Activity.make({ name: "poll", execute: nap("30 seconds") });
            return yield* Effect.as(humanReview("approve"), null);
          }),
        );
        const { memory, go } = makeDriver(flow);
        yield* go;
        memory.passTime("30 seconds");
        yield* go;
        expect(memory.rewind("poll", "Look again")).toBe(true);
        yield* go;
        expect(memory.waitingFor()).toEqual(["poll##DurableClock/nap"]);
      }),
    ));

  // @spec INV-WF-162
  it("cannot wait there for a person or a signal, and says so", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () => Effect.as(Activity.make({ name: "ask", execute: DurableDeferred.await(DurableDeferred.make("paid")) }), null));
        const { memory, go } = makeDriver(flow);
        yield* go;
        expect(memory.outcome()).toEqual({
          ok: false,
          error: { signature: "workflow_mistake", message: '"paid" is inside a step. Steps and waits belong in the workflow, between steps: in one, only a DurableClock and the execute of another workflow can wait' },
        });
      }),
    ));
});
