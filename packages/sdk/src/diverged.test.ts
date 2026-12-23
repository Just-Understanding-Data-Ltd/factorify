/** Changed code that no longer fits what its run has done: the engine says so, once it is sure. */
import { Effect, Schema } from "effect";
import { Activity, DurableDeferred } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { humanReview, type RunJournal, sleep, step, StepError, type StepFailed, waitForSignal, workflow, type WorkflowRun, type WorkflowServices } from "./index";
import { type MemoryRun, memoryRun, type MemoryRunOptions, testHost } from "./testing";

type Work = (name: string, ms?: number) => Effect.Effect<string, StepFailed, WorkflowRun>;
type Code = (work: Work) => Effect.Effect<object | string | void, StepFailed, WorkflowServices>;

/** Carries out attempts of a run with whatever code it is given, and notes what each new entry says it came instead of. */
const makeRun = (more: Partial<MemoryRunOptions> = {}) => {
  const memory: MemoryRun = memoryRun({ workflow: { name: "w", version: 1 }, input: null, ...more });
  const said: Array<string> = [];
  const work: Work = (name, ms = 1) => step(name, Effect.as(Effect.sleep(ms), name));
  const attempt = (code: Code) =>
    Effect.suspend(() => {
      const journal = memory.claim();
      const note = (name: string, insteadOf: string | undefined) => insteadOf !== undefined && said.push(`${name} instead of ${insteadOf}`);
      const listened: RunJournal = {
        ...journal,
        startStep: (asked) => Effect.tap(journal.startStep(asked), () => Effect.sync(() => note(asked.name, asked.insteadOf))),
        askWait: (wait, insteadOf) => Effect.tap(journal.askWait(wait, insteadOf), () => Effect.sync(() => note(wait.name, insteadOf))),
      };
      return runWorkflow(workflow("w", { version: 1, input: Schema.Null }, () => Effect.as(code(work), "done")), { journal: listened, host: testHost() });
    });
  return { memory, said, attempt };
};

describe("a replay that asks for something else than its run did", () => {
  // @spec INV-WF-082
  it("names the earliest finished entry it has not asked for when it starts a step, and goes on", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { memory, said, attempt } = makeRun();
        const flow =
          (charge: string): Code =>
          (work) =>
            Effect.gen(function* () {
              yield* work("facts");
              yield* work(charge);
              yield* work("mail");
              yield* humanReview("approve");
              return yield* work("ship");
            });
        yield* attempt(flow("charge"));
        expect(said).toEqual([]);
        memory.answer("approve", { ok: true, value: { by: "ann", automatic: false } });
        yield* attempt(flow("charge-card"));
        expect(said).toEqual(["charge-card instead of charge", "ship instead of charge"]);
        expect(memory.diverged()).toEqual([{ attempt: 2, name: "charge-card", insteadOf: "charge" }]);
        expect(memory.outcome()).toEqual({ ok: true, value: "done" });
      }),
    ));

  // @spec INV-WF-082
  it("names it when it asks for a wait as well", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { memory, said, attempt } = makeRun();
        yield* attempt((work) => Effect.andThen(work("draft"), humanReview("approve")));
        memory.answer("approve", { ok: true, value: { by: "ann", automatic: false } });
        yield* attempt((work) => Effect.andThen(work("draft"), waitForSignal("go", Schema.String)));
        expect(said).toEqual(["go instead of approve"]);
      }),
    ));

  // @spec INV-WF-082
  it("is recorded of a resumed run too, unless what is tried again had started before the entry left out had finished", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fails = step("check", new StepError({ signature: "off", message: "off" }));
        const flow =
          (film: string, cut: string): Code =>
          (work) =>
            Effect.gen(function* () {
              yield* work(film);
              yield* Effect.exit(fails);
              yield* work(cut);
              return yield* step("upload", new StepError({ signature: "bug", message: "bug" }));
            });
        const { memory, attempt } = makeRun();
        yield* attempt(flow("film", "cut"));
        memory.rerun();
        // What "check" says this time could have made "cut" needless.
        yield* attempt(flow("film", "trim"));
        expect(memory.diverged()).toEqual([]);
        memory.rerun();
        yield* attempt(flow("clip", "trim"));
        expect(memory.diverged()).toEqual([{ attempt: 3, name: "clip", insteadOf: "film" }]);
      }),
    ));

  const stop = humanReview("approve");
  // @spec INV-WF-082
  it.each<[string, Code]>([
    ["a race that is long decided", (work) => Effect.raceFirst(work("fast"), Effect.andThen(work("slow", 30), work("slower")))],
    ["a loser that finished after the winner", (work) => Effect.raceFirst(work("fast", 5), Effect.andThen(Effect.sleep(4), Effect.uninterruptible(work("late", 6))))],
    ["a step that a sibling's failure stopped", (work) =>
      Effect.exit(Effect.all([Effect.andThen(work("ok"), step("bad", new StepError({ signature: "no", message: "no" }))), Effect.andThen(work("other", 3), work("cut", 30))], { concurrency: 2 }))],
    ["a race of effect/workflow, whose branches a replay does not run again", () =>
      Effect.asVoid(Activity.raceAll("first", [Activity.make({ name: "a", success: Schema.String, execute: Effect.succeed("a") }), Activity.make({ name: "b", success: Schema.String, execute: Effect.delay(Effect.succeed("b"), 30) })]))],
    ["a deferred that the run completes itself before somebody signals it", (work) =>
      Effect.gen(function* () {
        const gate = DurableDeferred.make("gate", { success: Schema.String });
        const token = yield* DurableDeferred.token(gate);
        const open = Effect.andThen(work("open"), DurableDeferred.succeed(gate, { token, value: "open" }));
        yield* Effect.all([DurableDeferred.await(gate), open], { concurrency: 2 });
      })],
    ["code that does something slow of its own", (work) => Effect.raceFirst(work("quick", 2), Effect.andThen(Effect.sleep(8), work("after")))],
    ["a timer that rang after it had lost", (work) => Effect.raceFirst(work("fast"), sleep("nap", "1 minute"))],
  ])("says nothing of %s", (_, code) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { memory, said, attempt } = makeRun();
        const flow: Code = (work) => Effect.andThen(Effect.andThen(code(work), stop), work("ship"));
        yield* attempt(flow);
        memory.signal("gate", "from outside");
        memory.passTime("2 minutes");
        memory.answer("approve", { ok: true, value: { by: "ann", automatic: false } });
        yield* attempt(flow);
        expect(memory.outcome()).toEqual({ ok: true, value: "done" });
        expect(said).toEqual([]);
      }),
    ),
  );
});
