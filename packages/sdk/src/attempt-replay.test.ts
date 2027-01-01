import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Latch, Option } from "effect";
import { makeReplayCoordinator } from "./attempt-replay";

describe("makeReplayCoordinator", () => {
  it.effect("releases held finished entries strictly in original finish order", () =>
    Effect.gen(function* () {
      const stirred = yield* Latch.make();
      const replay = yield* makeReplayCoordinator({
        finished: [
          { name: "first", kind: "step", outcome: { ok: true, value: "one" } },
          { name: "second", kind: "step", outcome: { ok: true, value: "two" } },
        ],
        stirred,
        mistake: (msg) => Effect.die(new Error(msg)),
        onResetQuiet: () => undefined,
      });

      // Ask for `second` before `first`: `nextHeld(false)` waits for `first`, while `nextHeld(true)` yields `second`.
      const secondFiber = yield* Effect.forkChild(replay.recall({ name: "second", kind: "step" }));
      yield* Effect.yieldNow;
      expect(replay.nextHeld(false)).toBeUndefined();
      expect(replay.nextHeld(true)).toBe(1);

      const firstFiber = yield* Effect.forkChild(replay.recall({ name: "first", kind: "step" }));
      yield* Effect.yieldNow;
      expect(replay.nextHeld(false)).toBe(0);

      yield* replay.answerHeld(0);
      expect(yield* Fiber.join(firstFiber)).toEqual(Option.some({ ok: true, value: "one" }));

      expect(replay.nextHeld(false)).toBe(1);
      yield* replay.answerHeld(1);
      expect(yield* Fiber.join(secondFiber)).toEqual(Option.some({ ok: true, value: "two" }));

      expect(yield* replay.tryCatchUp(false)).toBe(true);
      expect(replay.leftOut()).toEqual({});
    }),
  );

  it.effect("tracks unconsumed signals and traces untagged failures to the last matching step", () =>
    Effect.gen(function* () {
      const stirred = yield* Latch.make();
      const replay = yield* makeReplayCoordinator({
        finished: [
          { name: "sigA", kind: "signal", outcome: { ok: true, value: "yes" } },
          { name: "stepFail", kind: "step", outcome: { ok: false, error: { signature: "boom", message: "bad", failure: { tag: "E1" } } } },
        ],
        stirred,
        mistake: (msg) => Effect.die(new Error(msg)),
        onResetQuiet: () => undefined,
      });

      expect(replay.signalsGivenUp()).toEqual(["sigA"]);
      expect(replay.traced({ signature: "boom", message: "bad", failure: { tag: "E1" } })).toEqual({
        signature: "boom",
        message: "bad",
        failure: { tag: "E1" },
        step: "stepFail",
      });
    }),
  );
});
