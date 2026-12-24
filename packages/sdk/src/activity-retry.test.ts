import { Duration, Effect, Schedule, Schema } from "effect";
import { Activity } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { Agent, agent, type AnyWorkflow, humanReview, inStep, judge, step, StepContext, StepError, workflow } from "./index";
import type { EntryOutcome } from "./protocol";
import { memoryRun, testHost, type TestHostOptions } from "./testing";

const run = Effect.runPromise;
const options = { version: 1, input: Schema.Null };
const [Writer, Critic] = [Agent("writer"), Agent("critic")];
const busy = (signature = "busy") => new StepError({ signature, message: `It is ${signature}`, retryable: true });
class Refused extends Schema.TaggedError<Refused>()("Refused", { code: Schema.Number, needs: Schema.Array(Schema.String), retryable: Schema.Boolean }) {}

/** Carries the run out until it ends or waits for a person. `attempts` counts how often a worker took it up. */
const carryOut = (flow: AnyWorkflow, maxAttempts = 5, host: TestHostOptions = {}) => {
  const machine = testHost(host);
  const memory = memoryRun({ workflow: flow, input: null, maxAttempts });
  let attempts = 0;
  const go = Effect.gen(function* () {
    while (memory.status() === "queued" && attempts < 40) {
      attempts += 1;
      yield* runWorkflow(flow, { journal: memory.claim(), host: machine });
      const next = memory.untilNextTimer();
      if (memory.status() === "waiting" && next !== undefined) memory.passTime(Duration.millis(next));
    }
  });
  const names = () => memory.entries().map(({ name }) => name);
  return { memory, go, names, attempts: () => attempts };
};

/** An activity called "post" that says each time what comes of it. */
const post = (outcome: (time: number) => Effect.Effect<string, StepError, StepContext>) => {
  let times = 0;
  const activity = Activity.make({ name: "post", success: Schema.String, error: StepError, execute: inStep(Effect.suspend(() => outcome((times += 1)))) });
  return { activity, times: () => times };
};

describe("Activity.retry", () => {
  // @spec INV-WF-153
  it("tries as often as it says, where without it the platform does by its own settings", () =>
    run(
      Effect.gen(function* () {
        const alone = post(() => busy());
        const byPlatform = carryOut(workflow("w", options, () => alone.activity));
        yield* byPlatform.go;
        expect([alone.times(), byPlatform.attempts(), byPlatform.names()]).toEqual([5, 5, ["post"]]);

        const retried = post(() => busy());
        const byCode = carryOut(workflow("w", options, () => retried.activity.pipe(Activity.retry({ times: 3 }))));
        yield* byCode.go;
        expect([retried.times(), byCode.attempts(), byCode.names()]).toEqual([4, 1, ["post", "post#2", "post#3", "post#4"]]);
        expect(byCode.memory.outcome()).toMatchObject({ ok: false, error: { signature: "busy" } });
      }),
    ));

  // @spec INV-WF-153
  it("leaves the worker between two tries on a schedule, and tries as often as that says", () =>
    run(
      Effect.gen(function* () {
        const { activity, times } = post(() => busy());
        const { go, memory, attempts } = carryOut(workflow("w", options, () => activity.pipe(Activity.retry({ schedule: Schedule.spaced("1 minute"), times: 2 }))));
        yield* go;
        expect([times(), attempts()]).toEqual([3, 3]);
        expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "busy" } });
      }),
    ));

  // @spec INV-WF-153
  it.each(["provider_rate_limit_someone", "spend_refused:daily", "spend_refused:queue"])("does not use up a try on %s, for which the run waits", (signature) =>
    run(
      Effect.gen(function* () {
        const { activity, times } = post((time) => (time < 3 ? busy(signature) : Effect.succeed("sent")));
        const { go, memory, names, attempts } = carryOut(workflow("w", options, () => activity.pipe(Activity.retry({ times: 1 }))));
        yield* go;
        expect([times(), attempts(), names()]).toEqual([3, 3, ["post"]]);
        expect(memory.outcome()).toEqual({ ok: true, value: "sent" });
      }),
    ),
  );

  it("decides by the type of the failure, and not after a defect", () =>
    run(
      Effect.gen(function* () {
        const refused = (codes: ReadonlyArray<number>) => {
          let times = 0;
          return Activity.make({
            name: "post",
            error: Refused,
            execute: Effect.suspend(() => new Refused({ code: codes[times++] ?? 0, needs: [], retryable: false })),
          });
        };
        const picky = carryOut(workflow("w", options, () => refused([503, 503, 402, 503]).pipe(Activity.retry({ times: 9, while: ({ code }) => code === 503 }), Effect.as(null))));
        yield* picky.go;
        expect(picky.names()).toEqual(["post", "post#2", "post#3"]);

        const broken = carryOut(workflow("w", options, () => Activity.make({ name: "post", execute: Effect.die("Broken") }).pipe(Activity.retry({ times: 9 }), Effect.as(null))));
        yield* broken.go;
        expect(broken.names()).toEqual(["post"]);
      }),
    ));

  // @spec INV-WF-154
  it("is one activity to whoever is paid for it: its tries share a key and what they noted, and know of each other", () =>
    run(
      Effect.gen(function* () {
        const seen: Array<readonly [string, string, boolean]> = [];
        const { activity } = post((time) =>
          Effect.gen(function* () {
            const { step, idempotencyKey, startedBefore } = yield* StepContext;
            seen.push([step, idempotencyKey, startedBefore]);
            return time < 3 ? yield* busy() : "sent";
          }),
        );
        const { go } = carryOut(workflow("w", options, () => activity.pipe(Activity.retry({ times: 5 }))));
        yield* go;
        expect(seen).toEqual([
          ["post", "run-1/post", false],
          ["post#2", "run-1/post", true],
          ["post#3", "run-1/post", true],
        ]);
      }),
    ));

  it("covers all the activities of what it is given", () =>
    run(
      Effect.gen(function* () {
        const { activity, times } = post((time) => (time < 2 ? busy() : Effect.succeed("sent")));
        const write = Activity.make({ name: "write", success: Schema.String, execute: Effect.succeed("text") });
        const { go, names } = carryOut(workflow("w", options, () => Effect.andThen(write, activity).pipe(Activity.retry({ times: 1 }))));
        yield* go;
        expect([times(), names()]).toEqual([2, ["write", "post", "write#2", "post#2"]]);
      }),
    ));

  // @spec INV-WF-155
  it("tells every try what the run was sent back with", () =>
    run(
      Effect.gen(function* () {
        const notes: Array<string | undefined> = [];
        const { activity } = post((time) =>
          Effect.gen(function* () {
            const { feedback } = yield* StepContext;
            notes.push(feedback?.note);
            return time % 2 === 1 ? yield* busy() : "sent";
          }),
        );
        const { go, memory } = carryOut(
          workflow("w", options, () =>
            Effect.gen(function* () {
              yield* activity.pipe(Activity.retry({ schedule: Schedule.spaced("1 minute"), times: 1 }));
              const { by } = yield* humanReview("approve", { rewindTo: "post" });
              return by;
            }),
          ),
        );
        yield* go;
        expect(memory.waitingFor()).toEqual(["approve"]);
        memory.rewind("post#2", "Warmer");
        yield* go;
        expect(notes).toEqual([undefined, undefined, "Warmer", "Warmer"]);
      }),
    ));
});

describe("Activity.retry on the short ways to make an activity", () => {
  // @spec INV-WF-153
  it("tries a step as often as it says, one that took too long as well", () =>
    run(
      Effect.gen(function* () {
        let times = 0;
        const hang = Effect.suspend(() => ((times += 1), Effect.never));
        const { go, memory, attempts, names } = carryOut(workflow("w", options, () => step("post", { timeout: "10 millis" }, hang).pipe(Activity.retry({ times: 2 }))));
        yield* go;
        expect([times, attempts(), names()]).toEqual([3, 1, ["post", "post#2", "post#3"]]);
        expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "step_timeout", step: "post#3" } });
      }),
    ));

  it("goes by what the failure says of itself, by any schedule, the same on a replay", () =>
    run(
      Effect.gen(function* () {
        const failures = [busy(), busy(), new StepError({ signature: "no_address", message: "There is none" })];
        let times = 0;
        const { go, names } = carryOut(
          workflow("w", options, () =>
            step("post", Effect.suspend(() => failures[times++] ?? Effect.succeed("sent"))).pipe(
              Activity.retry({ schedule: Schedule.spaced("1 minute"), times: 9, while: ({ retryable }) => retryable === true }),
            ),
          ),
        );
        yield* go;
        expect(times).toBe(3);
        expect(names().filter((name) => name.startsWith("post"))).toEqual(["post", "post#2", "post#3"]);
      }),
    ));

  it("asks an agent and a judge again", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", { ...options, agents: [Writer, Critic] }, () =>
          Effect.gen(function* () {
            const { value } = yield* agent("draft", { agent: Writer, prompt: "Write", returns: Schema.Struct({ words: Schema.Number }) }).pipe(Activity.retry({ times: 1 }));
            const { score } = yield* judge("check", { agent: Critic, prompt: "Judge" }).pipe(Activity.retry({ times: 1 }));
            return [value.words, score];
          }),
        );
        const answers = ["Sorry", { words: 3 }, "Hm", { score: 91 }];
        const { go, memory, names, attempts } = carryOut(flow, 5, { agent: () => answers.shift() ?? null });
        yield* go;
        expect(memory.outcome()).toEqual({ ok: true, value: [3, 91] });
        expect([attempts(), names()]).toEqual([1, ["draft", "draft#2", "check", "check#2"]]);
        expect(memory.entries().at(-1)).toMatchObject({ kind: "eval", score: 91 });
      }),
    ));
});

describe("a failure of the author's own type", () => {
  // @spec INV-WF-156
  it("is what the code makes of it: the platform reads no field of it", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () =>
          Activity.make({ name: "post", error: Refused, execute: Effect.fail(new Refused({ code: 1, needs: ["gpu"], retryable: true })) }).pipe(
            Effect.as(["sent"]),
            Effect.catchTag("Refused", ({ code, needs }) => Effect.succeed([code, ...needs])),
          ),
        );
        const { go, memory, attempts } = carryOut(flow);
        yield* go;
        expect(attempts()).toBe(1);
        expect(memory.outcome()).toEqual<EntryOutcome>({ ok: true, value: [1, "gpu"] });
      }),
    ));
});
