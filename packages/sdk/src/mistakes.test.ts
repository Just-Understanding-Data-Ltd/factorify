/** What is wrong with a workflow's own code ends its run, whatever that code does about it. */
import { Effect, Schema } from "effect";
import { Activity, Workflow } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { humanReview, step, type StepFailed, workflow, type WorkflowRun, type WorkflowServices } from "./index";
import type { EntryOutcome } from "./protocol";
import { memoryRun, testHost } from "./testing";

const options = { version: 1, input: Schema.Null };
type Code = Effect.Effect<object | string | void, object, WorkflowServices>;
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
    ["as the loser of a race", (twice) => Effect.race(Effect.delay(twice, 1), Effect.delay(Effect.succeed("won"), 20))],
    ["in a fiber nobody joins", (twice) => Effect.andThen(Effect.forkChild(twice), Effect.sleep(5))],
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
