/** Whether changed code still fits what a run has done, found without carrying anything out. */
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { humanReview, step, type StepFailed, waitForSignal, workflow, type WorkflowServices } from "./index";
import { replayRun, testWorkflow } from "./testing";

const ran: Array<string> = [];
const work = (name: string) => step(name, Effect.sync(() => (ran.push(name), name)));
const flowOf = (code: Effect.Effect<object | string, StepFailed, WorkflowServices>) => workflow("w", { version: 1, input: Schema.Null }, () => Effect.as(code, "done"));
const film = (draft: string) => flowOf(Effect.andThen(work(draft), Effect.andThen(humanReview("approve"), work("send"))));

describe("replaying a run through changed code", () => {
  /** What a run of the first version had done when it was put down, or once it had ended. */
  const historyOf = (approved: boolean) =>
    Effect.gen(function* () {
      const test = yield* testWorkflow(film("draft"), { input: null });
      if (approved) yield* test.approve("approve");
      ran.length = 0;
      return { input: null, entries: test.entries() };
    });

  // @spec INV-WF-092
  it("fits when the code asks for all of it, whether the run waits or has ended", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* replayRun(film("draft"), yield* historyOf(false))).toEqual({ fits: true, next: "approve" });
        expect(yield* replayRun(film("draft"), yield* historyOf(true))).toEqual({ fits: true });
        const { entries, input } = yield* historyOf(true);
        const forgotten = { name: "older", kind: "step", status: "forgotten", finishedSeq: 1, outcome: { ok: true, value: 1 } } as const;
        expect(yield* replayRun(film("draft"), { input, entries: [forgotten, ...entries] })).toEqual({ fits: true });
        expect(ran).toEqual([]);
      }),
    ));

  // @spec INV-WF-092
  it("names what is left out, and what comes instead of it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ended = yield* historyOf(true);
        expect(yield* replayRun(film("write"), ended)).toEqual({ fits: false, next: "write", leftOut: "draft" });
        expect(yield* replayRun(flowOf(work("draft")), ended)).toEqual({ fits: false, leftOut: "approve" });
        // Of two steps that ran at once, it is the one that finished first. The control plane lists them as they started.
        const done = (name: string, finishedSeq: number) => ({ name, kind: "step", finishedSeq, outcome: { ok: true, value: name } }) as const;
        expect(yield* replayRun(film("write"), { input: null, entries: [done("slow", 2), done("quick", 1)] })).toEqual({ fits: false, next: "write", leftOut: "quick" });
        expect(ran).toEqual([]);
      }),
    ));

  // @spec INV-WF-092
  it("says what the run would fail with", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ended = yield* historyOf(true);
        const signalled = flowOf(Effect.andThen(work("draft"), waitForSignal("approve", Schema.String)));
        const mistaken = yield* replayRun(signalled, ended);
        expect(mistaken).toMatchObject({ fits: false, error: { signature: "workflow_mistake" } });
        expect(mistaken.error?.message).toContain('"approve" is kept as "review"');
        const typed = flowOf(step("draft", { success: Schema.Struct({ text: Schema.String }) }, Effect.succeed({ text: "x" })));
        const misread = yield* replayRun(typed, ended);
        expect(misread.fits).toBe(false);
        expect(misread.error?.message).toContain("draft");
      }),
    ));
});
