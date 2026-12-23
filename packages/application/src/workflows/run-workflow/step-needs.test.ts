/** What a step took of its worker: what it needs, told as it starts, and how long it had run, also when it was stopped. */
import { StartStepInputSchema, StopStepInputSchema } from "@factorify/sdk/protocol";
import { Effect, Schema, Struct } from "effect";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig } from "@factorify/config";
import { sweepControlPlane } from "../maintenance";
import { later, ok, t, useWorkflowTest } from "./testing";

useWorkflowTest();

const film = { needs: ["film", "agent:claude"], resources: ["gpu", "provider"] };
const kept = { needs: '["film","agent:claude"]', resources: '["gpu","provider"]' };
const started = () => t.eventsOf("r1", "run_stage_started");
const stopped = () => t.eventsOf("r1", "run_stage_stopped");

describe("what a step took of its worker", () => {
  // It says no more after that: neither that the step ended, nor what it had held on to until then.
  // @spec INV-DUR-073
  it("is known of a worker that was killed, because it is told when the step starts", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const killed = yield* t.take("r1");
    yield* killed.startStep("render", "step", film);
    // The worker asks again when it did not get the answer.
    yield* killed.startStep("render", "step", film);
    later(3_600_000);
    yield* sweepControlPlane(t.deps, new Date());
    later(defaultFactorifyConfig.retry.maxIntervalSec * 1000);
    yield* t.register("w2");
    const next = yield* t.take("r1", "w2");
    yield* next.startStep("render", "step", { needs: [], resources: [] });
    yield* next.finishStep("render", ok());
    expect(started()).toEqual([
      { stageId: "render", kind: "step", attempt: 1, ...kept },
      { stageId: "render", kind: "step", attempt: 2, needs: "[]", resources: "[]" },
    ]);
    expect(t.eventsOf("r1", "run_attempt_closed")).toMatchObject([{ attempt: 1 }]);
    expect(t.eventsOf("r1", "run_stage_completed")).toMatchObject([{ stageId: "render", attempt: 2, ok: true }]);
    expect(stopped()).toEqual([]);
  })));

  // @spec INV-DUR-073
  it("is told once of a step that was stopped, also when the run is no longer that worker's", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("render", "step", film);
    expect(yield* run.stopStep("render", 0, { durationMs: 4_000 })).toEqual({ recorded: false });
    yield* run.stopStep("render", 0, { durationMs: 4_000 });
    expect(stopped()).toEqual([{ stageId: "render", attempt: 1, durationMs: 4_000, costMillicents: 0 }]);

    yield* run.startStep("cut", "step", film);
    later(3_600_000);
    expect(yield* t.code(run.stopStep("cut", 7, { durationMs: 9_000 }))).toBe("conflict");
    expect(yield* t.code(t.attemptOf("r1", 5).stopStep("cut", 0, { durationMs: 9_000 }))).toBe("conflict");
    expect(stopped().slice(1)).toEqual([{ stageId: "cut", attempt: 1, durationMs: 9_000, costMillicents: 7 }]);
    expect(t.spendOf("r1")).toBe(7);
  })));

  it("is nothing that an older worker need tell, or that an older control plane need know", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    expect(yield* run.startStep("render")).toMatchObject({ next: "run" });
    expect(yield* run.stopStep("render", 5)).toEqual({ recorded: true });
    expect([started(), stopped()]).toEqual([[{ stageId: "render", kind: "step", attempt: 1 }], []]);

    const start = { runId: "r1", attempt: 1, name: "render", kind: "step" };
    const stop = { runId: "r1", attempt: 1, name: "render", costMillicents: 0 };
    const before = [Struct.omit(StartStepInputSchema.fields, ["needs", "resources"]), Struct.omit(StopStepInputSchema.fields, ["durationMs"])] as const;
    expect(yield* Schema.decodeUnknownEffect(Schema.Struct(before[0]))({ ...start, ...film })).toEqual(start);
    expect(yield* Schema.decodeUnknownEffect(Schema.Struct(before[1]))({ ...stop, durationMs: 5 })).toEqual(stop);
  })));
});
