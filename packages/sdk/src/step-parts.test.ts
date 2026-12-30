import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { MAX_STEP_PARTS, recordPart, step, StepError, type StepPart, workflow } from "./index";
import { testWorkflow } from "./testing";

const SHEET: StepPart = { kind: "contact-sheet", ok: true, durationMs: 1200 };

/** A run of one step, which tells of these parts and then does the rest. */
const telling = (parts: ReadonlyArray<StepPart>, rest: Effect.Effect<string, StepError> = Effect.succeed("drawn")) =>
  testWorkflow(
    workflow("board", { version: 1, input: Schema.Struct({}) }, () => step("preview", Effect.andThen(Effect.forEach(parts, recordPart), rest))),
    { input: {} },
  );

describe("the parts that a step tells of", () => {
  it.effect("are kept with the step in the order that they ended, with what each says of itself", () => Effect.gen(function* () {
    const render: StepPart = { kind: "render", name: "film", ok: true, durationMs: 9000, waitedMs: 400, attempt: 2, program: "renderer", model: "small" };
    const test = yield* telling([SHEET, { ...SHEET, cached: true, durationMs: 3 }, render]);
    expect(test.state()).toEqual({ status: "finished", value: "drawn" });
    expect(test.entries()[0]?.parts).toEqual([SHEET, { ...SHEET, cached: true, durationMs: 3 }, render]);
  }));

  it.effect("are kept of a step that failed too, as a failure is what somebody looks for", () => Effect.gen(function* () {
    const broken: StepPart = { kind: "render", ok: false, durationMs: 50, errorSignature: "renderer_crashed" };
    const test = yield* telling([broken], Effect.fail(new StepError({ signature: "renderer_crashed", message: "The renderer stopped" })));
    expect(test.state()).toMatchObject({ status: "failed" });
    expect(test.entries()[0]?.parts).toEqual([broken]);
  }));

  it.effect("never fail a step: a part that says nothing readable is left out", () => Effect.gen(function* () {
    const test = yield* telling([{ kind: " ", ok: true, durationMs: 1 }, { kind: "check", ok: true, durationMs: Number.NaN }, SHEET]);
    expect(test.state()).toEqual({ status: "finished", value: "drawn" });
    expect(test.entries()[0]?.parts).toEqual([SHEET]);
  }));

  it.effect("are no more than a step may tell of, and the first ones are kept", () => Effect.gen(function* () {
    const many = Array.from({ length: MAX_STEP_PARTS + 5 }, (_, index) => ({ ...SHEET, name: `sheet-${index}` }));
    const test = yield* telling(many);
    expect(test.entries()[0]?.parts).toEqual(many.slice(0, MAX_STEP_PARTS));
  }));

  it.effect("are not there for a step that told of none", () => Effect.gen(function* () {
    expect((yield* telling([])).entries()[0]?.parts).toBeUndefined();
  }));
});
