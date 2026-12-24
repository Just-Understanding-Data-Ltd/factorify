/** What is wrong with a workflow's own code ends its run, whatever that code does about it. */
import { Effect, Schema } from "effect";
import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { humanReview, judge, sleep, step, StepError, type StepFailed, waitForSignal, workflow, type WorkflowRun, type WorkflowServices } from "./index";
import type { EntryOutcome } from "./protocol";
import { memoryRun, testHost } from "./testing";

const options = { version: 1, input: Schema.Null };
type Code = Effect.Effect<object | string | void | null, object, WorkflowServices>;
type Work = (name: string) => Effect.Effect<string, StepFailed, WorkflowRun>;

/** One attempt of a workflow, with the names of the steps that ran. */
const attemptAt = (codeOf: (work: Work) => Code) =>
  Effect.gen(function* () {
    const ran: Array<string> = [];
    const work: Work = (name) => step(name, Effect.sync(() => (ran.push(name), name)));
    const flow = workflow("w", options, () => Effect.as(codeOf(work), "fine"));
    const memory = memoryRun({ workflow: flow, input: null });
    yield* runWorkflow(flow, { journal: memory.claim(), host: testHost() });
    return { ran, status: memory.status(), outcome: memory.outcome(), entries: memory.entries().map(({ name }) => name) };
  });
const mistakeIn = (outcome: EntryOutcome | undefined) => (outcome?.ok === false && outcome.error.signature === "workflow_mistake" ? outcome.error.message : outcome);

const inner = Activity.make({ name: "inner", execute: Effect.void });

describe("a mistake that the workflow's code swallows", () => {
  // @spec INV-WF-004
  it.each<[string, (twice: Code) => Code]>([
    ["with Effect.exit", (twice) => Effect.exit(twice)],
    ["with Effect.catchCause", (twice) => Effect.catchCause(twice, () => Effect.succeed("caught"))],
    // The mistake cuts these waits short.
    ["as the loser of a race", (twice) => Effect.race(twice, Effect.delay(Effect.succeed("won"), "1 minute"))],
    ["in a fiber nobody joins", (twice) => Effect.andThen(Effect.forkChild(twice), Effect.sleep("1 minute"))],
  ])("ends the run all the same: %s", (_, swallow) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { ran, outcome } = yield* attemptAt((work) => Effect.andThen(work("draft"), swallow(work("draft"))));
        expect(mistakeIn(outcome)).toContain('named "draft"');
        expect(ran).toEqual(["draft"]);
      }),
    ),
  );

  // @spec INV-WF-004
  it("starts no step after it and asks nobody for a review", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const next of [Effect.asVoid(step("next", Effect.succeed("done"))), Effect.asVoid(humanReview("approve"))]) {
          const { status, outcome, entries } = yield* attemptAt((work) => Effect.andThen(work("draft"), Effect.andThen(Effect.exit(work("draft")), next)));
          expect(mistakeIn(outcome)).toContain('named "draft"');
          expect({ status, entries }).toEqual({ status: "failed", entries: ["draft"] });
        }
        // At once, before anything else has begun.
        const { entries } = yield* attemptAt((work) => Effect.andThen(Effect.exit(work("no name")), work("next")));
        expect(entries).toEqual([]);
      }),
    ));

  // @spec INV-WF-004
  it("still undoes what the workflow did", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { ran, outcome } = yield* attemptAt((work) =>
          Effect.gen(function* () {
            yield* work("reserve").pipe(Workflow.withCompensation(() => Effect.ignore(work("release"))));
            yield* Effect.exit(work("reserve"));
            return yield* humanReview("approve");
          }),
        );
        expect(mistakeIn(outcome)).toContain('named "reserve"');
        expect(ran).toEqual(["reserve", "release"]);
      }),
    ));

  // @spec INV-WF-004
  it.each<[string, string, (work: Work) => Code]>([
    ["a name that cannot be used", '"my draft" cannot be a name', (work) => work("my draft")],
    ["a step inside a step", '"inner" is inside a step', () => Activity.make({ name: "outer", execute: Effect.asVoid(Effect.exit(inner)) })],
  ])("can be another one: %s", (_, message, code) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { outcome } = yield* attemptAt((work) => Effect.exit(code(work)));
        expect(mistakeIn(outcome)).toContain(message);
      }),
    ),
  );
});

describe("a review that goes back to a step", () => {
  const made = (name: string) => step(name, Effect.succeed(name));

  // @spec INV-WF-140
  it.each<[string, string, Code]>([
    ["that the run does not have", 'It has: "draft", "polish"', Effect.andThen(made("draft"), Effect.andThen(made("polish"), humanReview("approve", { rewindTo: "drafts" })))],
    ["before it has any", "It has none yet", humanReview("approve", { rewindTo: "draft" })],
    ["that is the review itself", 'It has: "draft"', Effect.andThen(made("draft"), humanReview("approve", { rewindTo: "approve" }))],
  ])("ends the run before anybody is asked when it names one %s, and says which there are", (_, there, code) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { status, outcome, entries } = yield* attemptAt(() => code);
        expect(mistakeIn(outcome)).toMatch(/^The review "approve" goes back to "(drafts?|approve)" \(rewindTo\), and the run has no step of that name\. /);
        expect(mistakeIn(outcome)).toContain(there);
        expect({ status, asked: entries.includes("approve") }).toEqual({ status: "failed", asked: false });
      }),
    ),
  );

  // @spec INV-WF-140
  it("may name one that failed, or one that is still under way beside it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const failed = Effect.andThen(Effect.exit(step("draft", new StepError({ signature: "s", message: "m" }))), humanReview("approve", { rewindTo: "draft" }));
        const beside = Effect.all([humanReview("approve", { rewindTo: "draft" }), made("draft")], { concurrency: 2 });
        for (const code of [failed, beside]) expect((yield* attemptAt(() => code)).status).toBe("waiting");
      }),
    ));

  // @spec INV-WF-140
  it("does not end a run whose review was answered before", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const flow = (rewindTo: string) => workflow("w", options, () => Effect.as(Effect.andThen(made("draft"), Effect.andThen(humanReview("approve", { rewindTo }), humanReview("again"))), "fine"));
        const memory = memoryRun({ workflow: flow("draft"), input: null });
        yield* runWorkflow(flow("draft"), { journal: memory.claim(), host: testHost() });
        memory.answer("approve", { ok: true, value: { by: "ann", automatic: false } });
        yield* runWorkflow(flow("drafts"), { journal: memory.claim(), host: testHost() });
        expect({ outcome: memory.outcome(), status: memory.status() }).toEqual({ outcome: undefined, status: "waiting" });
      }),
    ));
});

describe("a replay that asks for a name as another kind of thing than it was", () => {
  /** What a run ends with whose journal holds "a", finished by the first code, when it goes on with the second. */
  const changed = (before: Code, after: Code) =>
    Effect.gen(function* () {
      const make = (code: Code) => workflow("w", options, () => Effect.as(Effect.andThen(Effect.exit(code), humanReview("approve")), "passed"));
      const memory = memoryRun({ workflow: make(before), input: null });
      const attempt = (code: Code) => runWorkflow(make(code), { journal: memory.claim(), host: testHost() });
      memory.signal("a", "yes");
      yield* attempt(before);
      memory.passTime("1 minute");
      memory.answer("approve", { ok: true, value: { by: "ann", automatic: false } });
      yield* attempt(after);
      return memory.outcome();
    });
  const deferred = DurableDeferred.make("a", { success: Schema.String });

  // @spec INV-WF-081
  it.each<[string, string, Code, Code]>([
    ["step", "signal", step("a", Effect.succeed("yes")), waitForSignal("a", Schema.String)],
    ["step", "review", step("a", Effect.succeed("yes")), humanReview("a")],
    ["step", "eval", step("a", Effect.succeed("90")), judge("a", { handler: Effect.succeed({ score: 90 }) })],
    ["step", "signal", step("a", Effect.succeed("yes")), DurableDeferred.await(deferred)],
    ["step", "timer", step("DurableClock/a", Effect.succeed("yes")), DurableClock.sleep({ name: "a", duration: "1 minute" })],
    ["signal", "step", waitForSignal("a", Schema.String), step("a", Effect.succeed("yes"))],
    ["timer", "signal", sleep("a", "1 minute"), waitForSignal("a", Schema.Null)],
  ])("ends the run with a mistake that names both: a %s is asked for as a %s", (was, is, before, after) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const message = mistakeIn(yield* changed(before, after));
        expect(message).toMatch(new RegExp(`^"(DurableClock/)?a" is kept as "${was}" .* asks for it as "${is}"`));
      }),
    ),
  );

  // @spec INV-WF-081
  it("does not take the result a workflow gave its own deferred for another kind", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const own = Effect.andThen(DurableDeferred.into(Effect.succeed("own"), deferred), DurableDeferred.await(deferred));
        expect(yield* changed(own, own)).toEqual({ ok: true, value: "passed" });
      }),
    ));
});
