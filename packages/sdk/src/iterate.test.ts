import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { LanguageModel } from "effect/ai";
import { TestClock } from "effect/testing";
import { Activity, Workflow } from "effect/workflow";
import { Needs } from "./annotations";
import { defineFactory } from "./factory";
import { Agent, agentThread, throughAgent } from "./index";
import { iterate, timed } from "./iterate";
import { StepError } from "./journal";
import { AgentThreadSchema } from "./protocol";
import { replayRun, testFactory } from "./testing";

describe("iterate", () => {
  it.effect("enforces minSteps even when work signals done early and injects steer prompts", () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly step: number; readonly prompt: string | undefined; readonly previous: string | undefined }> = [];
      const result = yield* iterate({
        minSteps: 3,
        maxSteps: 6,
        start: () => {
          seen.push({ step: 1, prompt: undefined, previous: undefined });
          return Effect.succeed({ state: "draft-1", done: true });
        },
        steer: ({ step, reason }) =>
          reason === "min_steps" ? `Only ${step} pass(es) done; push further and rewrite.` : "Keep going.",
        next: ({ step, state, prompt }) => {
          seen.push({ step, prompt, previous: state });
          return Effect.succeed({ state: `draft-${step}`, done: true });
        },
      });

      expect(result).toEqual({
        state: "draft-3",
        history: ["draft-1", "draft-2", "draft-3"],
        steps: 3,
        elapsedSec: 0,
        stoppedBy: "done",
      });
      expect(seen).toEqual([
        { step: 1, prompt: undefined, previous: undefined },
        { step: 2, prompt: "Only 1 pass(es) done; push further and rewrite.", previous: "draft-1" },
        { step: 3, prompt: "Only 2 pass(es) done; push further and rewrite.", previous: "draft-2" },
      ]);
    }),
  );

  it.effect("stops at maxSteps when work never signals done", () =>
    Effect.gen(function* () {
      const result = yield* iterate({
        minSteps: 1,
        maxSteps: 4,
        start: () => Effect.succeed({ state: "1:initial", done: false }),
        steer: ({ nextStep }) => `Pass ${nextStep}`,
        next: ({ step, prompt }) => Effect.succeed({ state: `${step}:${prompt}`, done: false }),
      });

      expect(result.stoppedBy).toBe("max_steps");
      expect(result.steps).toBe(4);
      expect(result.history).toEqual(["1:initial", "2:Pass 2", "3:Pass 3", "4:Pass 4"]);
    }),
  );

  it.effect("enforces minDurationSec and injects a min_duration steer prompt when finished early", () =>
    Effect.gen(function* () {
      const reasons: Array<string> = [];
      const result = yield* iterate({
        minSteps: 1,
        maxSteps: 10,
        minDurationSec: 1800,
        start: () => Effect.succeed({ state: { step: 1, prompt: "first" }, workedSec: 600, done: true }),
        steer: ({ elapsedSec, reason }) => {
          reasons.push(reason);
          return `You stopped after ${Math.floor(elapsedSec / 60)} minutes. Attack it again and improve it.`;
        },
        next: ({ step, prompt }) => Effect.succeed({ state: { step, prompt }, workedSec: 600, done: true }),
      });

      expect(result.stoppedBy).toBe("done");
      expect(result.steps).toBe(3);
      expect(result.elapsedSec).toBe(1800);
      expect(reasons).toEqual(["min_duration", "min_duration"]);
      expect(result.history[1]?.prompt).toBe("You stopped after 10 minutes. Attack it again and improve it.");
      expect(result.history[2]?.prompt).toBe("You stopped after 20 minutes. Attack it again and improve it.");
    }),
  );

  it.effect("stops at maxDurationSec once minSteps is met", () =>
    Effect.gen(function* () {
      const result = yield* iterate({
        minSteps: 2,
        maxSteps: 10,
        maxDurationSec: 3000,
        start: () => Effect.succeed({ state: 1, workedSec: 1200, done: false }),
        next: ({ step }) => Effect.succeed({ state: step, workedSec: 1200, done: false }),
      });

      expect(result.stoppedBy).toBe("max_duration");
      expect(result.steps).toBe(3);
      expect(result.elapsedSec).toBe(3600);
    }),
  );

  it.effect("measures active duration with timed() using Effect Clock", () =>
    Effect.gen(function* () {
      const measured = yield* timed(
        Effect.gen(function* () {
          yield* TestClock.adjust("12 minutes");
          return "refined";
        }),
      );
      expect(measured).toEqual({ value: "refined", workedSec: 720 });
    }),
  );

  it.effect("works inside a replayable Factorify workflow steering the same agent thread", () =>
    Effect.gen(function* () {
      const Writer = Agent("writer", { instructions: "Write clearly." });
      const TurnResult = Schema.Struct({
        text: Schema.String,
        thread: Schema.UndefinedOr(AgentThreadSchema),
        workedSec: Schema.Finite,
      });

      const RefineDraft = Workflow.make("refine-draft", {
        payload: { topic: Schema.String },
        success: Schema.String,
        error: StepError,
        idempotencyKey: ({ topic }) => topic,
      });

      const askWriter = (
        step: number,
        prompt: string,
        who: Parameters<typeof throughAgent>[0],
      ) =>
        Activity.make({
          name: `draft-${step}`,
          success: TurnResult,
          error: StepError,
          execute: timed(LanguageModel.generateText({ prompt }).pipe(throughAgent(who))).pipe(
            Effect.map(({ value, workedSec }) => ({
              text: value.text,
              thread: agentThread(value),
              workedSec,
            })),
          ),
        })
          .annotate(Needs, [Writer])
          .pipe(Effect.map((turn) => ({ state: turn, workedSec: turn.workedSec, done: true })));

      const RefineDraftLive = RefineDraft.toLayer(
        Effect.fnUntraced(function* ({ topic }) {
          const outcome = yield* iterate({
            minSteps: 2,
            maxSteps: 5,
            minDurationSec: 1800,
            start: () => askWriter(1, `Write a tight draft about ${topic}.`, { agent: Writer }),
            steer: ({ elapsedSec, reason }) =>
              reason === "min_duration"
                ? `Only ${Math.floor(elapsedSec / 60)} minutes spent. Attack the weakest point and rewrite.`
                : "Tighten the opening and try one more pass.",
            next: ({ step, state, prompt }) =>
              askWriter(step, prompt, state.thread ? { thread: state.thread } : { agent: Writer }),
          });
          return outcome.state.text;
        }),
      );

      const factory = defineFactory({
        workflow: RefineDraft,
        layer: RefineDraftLive,
        agents: [Writer],
      });

      const run = yield* testFactory(factory, {
        input: { topic: "tides" },
        agent: {
          writer: (_ask, step) =>
            Effect.gen(function* () {
              yield* TestClock.adjust("10 minutes");
              return `Revision from ${step}`;
            }),
        },
      });

      expect(run.state()).toEqual({ status: "finished", value: "Revision from draft-3" });
      expect(run.entries().map(({ name }) => name)).toEqual(["draft-1", "draft-2", "draft-3"]);
      const asked = run.asked();
      expect(asked[0]?.prompt).toContain("Write a tight draft about tides.");
      expect(asked[1]?.prompt).toContain("Tighten the opening and try one more pass.");
      expect(asked[2]?.prompt).toContain("Only 20 minutes spent. Attack the weakest point and rewrite.");
      // Passes 2 and 3 continued the exact same agent thread opened on pass 1.
      expect(asked[0]?.thread).toBeUndefined();
      expect(asked[1]?.thread?.sessionId).toBeDefined();
      expect(asked[2]?.thread?.sessionId).toBe(asked[1]?.thread?.sessionId);
      // Deterministic replay from the recorded journal produces zero drift.
      expect(yield* replayRun(factory.workflow, { input: { topic: "tides" }, entries: run.entries() })).toEqual({
        fits: true,
      });
    }),
  );
});
