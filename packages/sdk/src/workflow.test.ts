import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Cause, Effect, Exit, Schema } from "effect";
import type { Activity } from "effect/workflow";
import { agent, ArtifactSchema, askAgent, command, humanReview, isWorkflow, judge, publishFile, runChild, sleep, step, StepContext, StepError, StepFailed, waitForSignal, workflow, type WorkflowRun, type WorkflowServices } from "./index";
import { testWorkflow } from "./testing";

const Topic = Schema.Struct({ title: Schema.String });
const input = { title: "Tides" };

const article = workflow("article", { version: 1, input: Topic }, (topic, info) =>
  Effect.gen(function* () {
    const facts = yield* agent("research", { prompt: `Facts for ${topic.title}` });
    const drafts = yield* Effect.forEach([1, 2, 3], (n) => agent(`draft-${n}`, { prompt: `Draft ${n} from ${facts.value}` }), { concurrency: 3 });
    const verdict = yield* judge("judge", { prompt: "Judge" });
    yield* humanReview("approve", { rewindTo: "research", show: { score: verdict.score } });
    return { best: drafts[0]?.value ?? "", tone: info.arm["tone"] ?? null };
  }),
);

describe("an author's workflow", () => {
  it.effect("runs steps, a judge and a review, and is replayed without asking the agent twice", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const test = yield* testWorkflow(article, {
        input,
        arm: { tone: "dry" },
        costMillicents: 5,
        agent: ({ prompt }, name) => {
          asked.push(prompt);
          return name === "judge" ? 'Here you go:\n```json\n{"score": 91, "problems": ["shorter", "warmer"]}\n```' : `<${prompt}>`;
        },
      });
      expect(test.state()).toEqual({ status: "waiting", waitingFor: ["approve"] });
      expect(asked).toHaveLength(5);
      expect(test.entries().map((entry) => entry.name)).toEqual(["research", "draft-1", "draft-2", "draft-3", "judge", "approve"]);
      const judged = test.entries().find((entry) => entry.name === "judge");
      expect(judged).toMatchObject({
        kind: "eval",
        score: 91,
        blockers: 0,
        costMillicents: 5,
        outcome: { ok: true, value: { score: 91, blockers: 0, note: "shorter\nwarmer", passed: true } },
      });
      expect(yield* test.approve("approve")).toEqual({
        status: "finished",
        value: { best: "<Draft 1 from <Facts for Tides>>", tone: "dry" },
      });
      expect(asked).toHaveLength(5);
    }));

  // @spec INV-WF-021
  it.live("gives a step that was sent back the note and what it made before, and repeats only what followed it", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const test = yield* testWorkflow(article, {
        input,
        agent: ({ prompt }, name) => {
          asked.push(name);
          if (name === "judge") return '{"score": 90}';
          const facts = name === "research" && prompt.includes("more dates") ? `second facts; ${prompt}` : "first facts";
          // Long enough for the drafts to run side by side.
          return Effect.delay(Effect.succeed(facts), "5 millis");
        },
      });
      yield* test.approve("approve");
      yield* test.sendBack("draft-2", "shorter");
      // draft-1 and draft-3 ran beside draft-2, so they stay.
      expect(asked.slice(5)).toEqual(["draft-2", "judge"]);

      asked.length = 0;
      yield* test.sendBack("research", "more dates");
      expect(asked).toEqual(["research", "draft-1", "draft-2", "draft-3", "judge"]);
      const research = test.entries().find((entry) => entry.name === "research");
      expect(research?.outcome).toMatchObject({
        ok: true,
        value: { value: "second facts; Facts for Tides\n\nYour previous version:\nfirst facts\n\nIt was sent back with this note:\nmore dates" },
      });
    }));

  it.effect("gives what the review page asked for to the workflow, and to the step the run goes back to", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const film = workflow("film", { version: 1, input: Topic }, () =>
        Effect.gen(function* () {
          yield* agent("cut", { prompt: "Cut it" });
          const { by, note, tags, data } = yield* humanReview("look", { rewindTo: "cut", page: "film" });
          return { by, note: note ?? null, tags: tags ?? null, data: data ?? null };
        }),
      );
      const test = yield* testWorkflow(film, { input, agent: ({ prompt }) => (asked.push(prompt), "a cut") });
      yield* test.sendBack("cut", "Fix the hands", { tags: ["hands", "sound"], data: { likeness: 2 } });
      expect(asked[1]).toBe(
        'Cut it\n\nYour previous version:\na cut\n\nIt was sent back with this note:\nFix the hands\n\nThe reviewer marked it: hands, sound\n\nThe reviewer\'s own fields:\n{"likeness":2}',
      );
      yield* test.sendBack("cut", "", { data: { likeness: 3 } });
      expect(asked[2]).toMatch(/It was sent back\.\n\nThe reviewer's own fields:\n{"likeness":3}$/);
      expect(yield* test.approve("look", { note: "Yes", tags: ["ready"], data: { likeness: 5 } })).toEqual({
        status: "finished",
        value: { by: "tester", note: "Yes", tags: ["ready"], data: { likeness: 5 } },
      });
    }));

  it.effect("gives a review a surface of its own, and the workflow what the reviewer attached", () =>
    Effect.gen(function* () {
      const surface = { html: "<h1>Is it warm?</h1>", css: "h1 { animation: rise 1s }" };
      const hands = { artifactId: "art_1", name: "hands.png", mimeType: "image/png", url: "/v1/artifacts/r1/hands.png", bytes: 10, sha256: "sha" };
      const asked: Array<string> = [];
      const film = workflow("film", { version: 1, input: Topic }, () =>
        Effect.gen(function* () {
          yield* agent("cut", { prompt: "Cut it" });
          const { attachments = [] } = yield* humanReview("look", { rewindTo: "cut", surface });
          return attachments.map(({ name }) => name);
        }),
      );
      const test = yield* testWorkflow(film, { input, agent: ({ prompt }) => (asked.push(prompt), "a cut") });
      expect(test.entries().at(-1)?.wait).toEqual({ kind: "review", name: "look", rewindTo: "cut", surface });
      yield* test.sendBack("cut", "", { attachments: [hands] });
      expect(asked[1]).toMatch(/It was sent back\.\n\nThe reviewer attached, to show what is meant:\n- hands\.png \(image\/png\), at \/v1\/artifacts\/r1\/hands\.png$/);
      expect(yield* test.approve("look", { attachments: [hands] })).toEqual({ status: "finished", value: ["hands.png"] });
    }));

  it.effect("lets a workflow rework with a loop and numbered names", () =>
    Effect.gen(function* () {
      const reworked = workflow("reworked", { version: 1, input: Topic }, () =>
        Effect.gen(function* () {
          let note = "";
          for (let n = 1; n <= 3; n++) {
            const draft = yield* agent(`draft-${n}`, { prompt: `Write it. ${note}` });
            const verdict = yield* judge(`judge-${n}`, { handler: Effect.succeed(n < 3 ? { score: 95, blockers: 1, problems: [`problem ${n}`] } : { score: 85 }) });
            if (verdict.passed) return draft.value;
            note = verdict.note;
          }
          return "gave up";
        }),
      );
      const test = yield* testWorkflow(reworked, { input, agent: ({ prompt }) => prompt });
      expect(test.state()).toEqual({ status: "finished", value: "Write it. problem 2" });
    }));

  it.effect("tries a verdict that is not one again, then fails", () =>
    Effect.gen(function* () {
      let asked = 0;
      const judged = workflow("judged", { version: 1, input: Topic }, () => judge("judge", { needs: ["agent"], handler: Effect.map(askAgent({ prompt: "Judge" }), ({ value }) => value) }));
      const test = yield* testWorkflow(judged, {
        input,
        maxAttempts: 3,
        agent: () => {
          asked += 1;
          return "It is lovely";
        },
      });
      expect(asked).toBe(3);
      expect(test.state()).toMatchObject({ status: "failed", error: { signature: "no_verdict" } });
    }));

  // @spec INV-WF-027
  it.effect("ends failed when its last verdict turns the work down, until a review or the factory's rule passes it", () =>
    Effect.gen(function* () {
      const reviewed = workflow("reviewed", { version: 1, input: Topic }, () =>
        Effect.gen(function* () {
          const { passed } = yield* judge("judge", { prompt: "Judge" });
          if (!passed) return "as it is";
          const { by } = yield* humanReview("approve");
          return by;
        }),
      );
      const judged = (score: number) => testWorkflow(reviewed, { input, agent: () => ({ score }), passMark: 80, approvalMode: "auto_approve", autoApproveMinScore: 90 });
      expect((yield* judged(79)).state()).toEqual({
        status: "failed",
        error: { signature: "below_pass_mark", message: '"judge" scored 79 with 0 blockers; the pass mark is 80 with none' },
      });
      expect((yield* judged(89)).state()).toEqual({ status: "waiting", waitingFor: ["approve"] });
      expect((yield* judged(90)).state()).toEqual({ status: "finished", value: "system:auto_approve" });
    }));

  it.effect("waits for time, signals and child runs", () =>
    Effect.gen(function* () {
      const clip = workflow("clip", { version: 2, input: Schema.Struct({ at: Schema.Date }), output: Schema.Struct({ made: Schema.Date }) }, ({ at }) =>
        Effect.succeed({ made: at }),
      );
      const waits = workflow("waits", { version: 1, input: Topic, output: Schema.Date }, () =>
        Effect.gen(function* () {
          yield* sleep("cooldown", "3 hours");
          const reply = yield* waitForSignal("reply", Schema.Struct({ on: Schema.Date }));
          const child = yield* runChild("clip", clip, { factoryId: "clips", title: "A clip", input: { at: reply.on }, parentClosePolicy: "abandon" });
          return child.made;
        }),
      );
      const test = yield* testWorkflow(waits, { input });
      expect(test.state()).toEqual({ status: "waiting", waitingFor: ["cooldown"] });
      expect(yield* test.passTime("2 hours")).toEqual({ status: "waiting", waitingFor: ["cooldown"] });
      expect(yield* test.passTime("1 hour")).toEqual({ status: "waiting", waitingFor: ["reply"] });
      const day = "2026-02-03T00:00:00.000Z";
      expect(yield* test.signal("reply", { on: day })).toEqual({ status: "waiting", waitingFor: ["clip"] });
      expect(test.entries().at(-1)?.wait).toEqual({ kind: "child", name: "clip", factoryId: "clips", title: "A clip", input: { at: day }, parentClosePolicy: "abandon" });
      expect(yield* test.finishChild("clip", { made: day })).toEqual({ status: "finished", value: new Date(day) });
    }));

  it.effect("lets time pass as it does for a real run, so what a workflow does every hour happens each hour", () =>
    Effect.gen(function* () {
      const reminds = (nameOf: (hour: number) => string) =>
        workflow("reminds", { version: 1, input: Topic }, () =>
          Effect.gen(function* () {
            for (let hour = 1; ; hour += 1) {
              yield* sleep(`wait-${hour}`, "1 hour");
              yield* step(nameOf(hour), Effect.succeed("sent"));
            }
          }).pipe(Effect.raceFirst(Effect.as(sleep("enough", "210 minutes"), "nobody answered"))),
        );
      const test = yield* testWorkflow(reminds((hour) => `remind-${hour}`), { input });
      const reminders = () => test.entries().flatMap(({ name }) => (name.startsWith("remind") ? [name] : []));
      yield* test.passTime("150 minutes");
      expect(reminders()).toEqual(["remind-1", "remind-2"]);
      expect(yield* test.passTime("1 day")).toEqual({ status: "finished", value: "nobody answered" });
      expect(reminders()).toEqual(["remind-1", "remind-2", "remind-3"]);
      // A mistake that only the second hour brings to light.
      const unnumbered = yield* testWorkflow(reminds(() => "remind"), { input });
      expect(JSON.stringify(yield* unnumbered.passTime("1 day"))).toContain("Two things in this run are named");
    }));

  it.effect("fails with a typed StepFailed when a child run fails or a signal does not fit", () =>
    Effect.gen(function* () {
      const child = workflow("child", { version: 1, input: Topic }, () => Effect.succeed(1));
      const parent = workflow("parent", { version: 1, input: Topic }, (topic) =>
        runChild("child", child, { factoryId: "children", title: "Child", input: topic }).pipe(
          Effect.catchTag("StepFailed", (failed) => Effect.succeed(`${failed.step}: ${failed.message}`)),
        ),
      );
      const failed = yield* testWorkflow(parent, { input });
      expect(yield* failed.failChild("child", { signature: "x", message: "no luck" })).toEqual({ status: "finished", value: "child: no luck" });

      // What a workflow checks besides cannot be said to whoever sends the signal.
      const even = Schema.Number.pipe(Schema.check(Schema.makeFilter((n: number) => n % 2 === 0)));
      const signalled = yield* testWorkflow(workflow("signalled", { version: 1, input: Topic }, () => waitForSignal("reply", even)), { input });
      expect(yield* signalled.signal("reply", 7)).toMatchObject({ status: "failed", error: { signature: "value_unreadable", step: "reply" } });
      // Run again, it waits for another one.
      expect(yield* signalled.rerun).toEqual({ status: "waiting", waitingFor: ["reply"] });
      expect(yield* signalled.signal("reply", 8)).toEqual({ status: "finished", value: 8 });
    }));

  // @spec INV-DUR-052
  it.effect("says what value a signal takes, and ends a test that sends another", () =>
    Effect.gen(function* () {
      const counted = workflow("counted", { version: 1, input: Topic }, () => waitForSignal("reply", Schema.Struct({ pages: Schema.Int })));
      const test = yield* testWorkflow(counted, { input });
      expect(test.entries()).toMatchObject([{ wait: { accepts: { schema: { type: "object", properties: { pages: { type: "integer" } } } } } }]);
      const refused = yield* Effect.flip(Effect.sandbox(test.signal("reply", { pages: "ten" })));
      expect(Cause.pretty(refused)).toContain('The signal "reply" was refused');
      expect(test.state()).toEqual({ status: "waiting", waitingFor: ["reply"] });
      expect(yield* test.signal("reply", { pages: 10 })).toEqual({ status: "finished", value: { pages: 10 } });
    }));

  it.effect("keeps values that a schema describes, and gives the same value on a replay", () =>
    Effect.gen(function* () {
      const seen: Array<Date> = [];
      const dated = workflow("dated", { version: 1, input: Topic }, () =>
        Effect.gen(function* () {
          seen.push(yield* step("when", { success: Schema.Date }, Effect.succeed(new Date(0))));
          yield* humanReview("approve");
          return true;
        }),
      );
      const test = yield* testWorkflow(dated, { input });
      yield* test.approve("approve");
      expect(seen).toEqual([new Date(0), new Date(0)]);
    }));

  it.effect("runs commands and publishes files, and hands the file on as the step's artifact", () =>
    Effect.gen(function* () {
      const render = workflow("render", { version: 1, input: Topic }, (topic) =>
        step("render", { needs: ["gpu"], success: ArtifactSchema }, Effect.andThen(command(["render", topic.title], { stdin: "scene" }), publishFile("out.mp4"))),
      );
      const ran: Array<string> = [];
      const test = yield* testWorkflow(render, {
        input,
        command: ({ command: program, stdin }) => {
          ran.push(`${program.join(" ")} < ${stdin}`);
          return "ok";
        },
      });
      expect(ran).toEqual(["render Tides < scene"]);
      expect(test.state()).toMatchObject({ status: "finished", value: { uri: "memory://out.mp4", mimeType: "video/mp4" } });
    }));

  it.effect("tells a handler which step and attempt it is", () =>
    Effect.gen(function* () {
      const Who = Schema.Struct({ runId: Schema.String, name: Schema.String, attempt: Schema.Number, idempotencyKey: Schema.String, back: Schema.Boolean });
      const facts = workflow("facts", { version: 1, input: Topic }, (_, info) =>
        Effect.map(
          step("who", { success: Who }, StepContext.use(({ runId, step: name, attempt, idempotencyKey, feedback }) => Effect.succeed({ runId, name, attempt, idempotencyKey, back: feedback !== undefined }))),
          (who) => ({ ...who, title: info.title, passMark: info.passMark, rubric: info.rubric ?? null }),
        ),
      );
      const test = yield* testWorkflow(facts, { input, runId: "r9", title: "A title", passMark: 70, rubric: "[]" });
      expect(test.state()).toEqual({
        status: "finished",
        value: { runId: "r9", name: "who", attempt: 1, idempotencyKey: "r9/who", back: false, title: "A title", passMark: 70, rubric: "[]" },
      });
    }));

  it.effect("reports what a test forgot to provide", () =>
    Effect.gen(function* () {
      const test = yield* testWorkflow(article, { input });
      const state = test.state();
      if (state.status !== "failed") return expect(state.status).toBe("failed");
      expect(state.error.signature).toBe("not_in_test");
      expect(state.error.message).toContain('"research"');
    }));

  it.effect("ends a test that answers what the run does not wait for", () =>
    Effect.gen(function* () {
      const test = yield* testWorkflow(article, { input, agent: () => '{"score": 90}' });
      for (const wrong of [test.approve("aprove"), test.finishChild("clip", 1), test.sendBack("aprove", "no")]) {
        expect(Exit.isFailure(yield* Effect.exit(wrong))).toBe(true);
      }
      expect(test.state()).toEqual({ status: "waiting", waitingFor: ["approve"] });
    }));

  it("is recognised by its guard and keeps its name and version through JSON", () => {
    expect(isWorkflow(article)).toBe(true);
    expect(isWorkflow({ name: "article", version: 1 })).toBe(false);
    expect(isWorkflow(undefined)).toBe(false);
    const asJson = Schema.decodeSync(Schema.fromJsonString(Schema.Struct({ name: Schema.String, version: Schema.Number })));
    expect(asJson(JSON.stringify(article))).toEqual({ name: "article", version: 1 });
  });
});

/**
 * Whether a function can be called with these arguments. TypeScript compares a generic signature loosely
 * here, so where a schema decides a type parameter the test names it.
 */
type Takes<F, Arguments extends ReadonlyArray<object | string>> = F extends (...given: Arguments) => object ? true : false;

describe("types", () => {
  type Step = typeof step;
  type Workflow = typeof workflow;
  type Input = { readonly version: 1; readonly input: typeof Topic };

  it("takes a step that answers with text, or with what its schema says, and no other", () => {
    expectTypeOf<Takes<Step, [string, Effect.Effect<string>]>>().toEqualTypeOf<true>();
    expectTypeOf<Takes<Step, [string, { needs: Array<string> }, Effect.Effect<string>]>>().toEqualTypeOf<true>();
    expectTypeOf<Takes<Step, [string, { success: typeof Schema.Number }, Effect.Effect<number>]>>().toEqualTypeOf<true>();

    expectTypeOf<Takes<Step, [string, Effect.Effect<Date>]>>().toEqualTypeOf<false>();
    expectTypeOf<Takes<Step, [string, Effect.Effect<number>]>>().toEqualTypeOf<false>();
    expectTypeOf<Takes<Step, [string, { needs: Array<string> }, Effect.Effect<string | undefined>]>>().toEqualTypeOf<false>();
    type StepOfNumber = typeof step<number, number, never>;
    expectTypeOf<Takes<StepOfNumber, [string, { success: typeof Schema.Number }, Effect.Effect<number>]>>().toEqualTypeOf<true>();
    expectTypeOf<Takes<StepOfNumber, [string, { success: typeof Schema.Number }, Effect.Effect<string>]>>().toEqualTypeOf<false>();
  });

  it("does not take a step inside a step", () => {
    expectTypeOf<Takes<Step, [string, Effect.Effect<string, never, StepContext>]>>().toEqualTypeOf<true>();
    expectTypeOf<Takes<Step, [string, ReturnType<typeof humanReview>]>>().toEqualTypeOf<false>();
    expectTypeOf<Takes<Step, [string, Effect.Effect<string, never, WorkflowRun>]>>().toEqualTypeOf<false>();
  });

  it("takes a judge that answers with a verdict or text", () => {
    expectTypeOf<Takes<typeof judge, [string, { handler: Effect.Effect<string> }]>>().toEqualTypeOf<true>();
    expectTypeOf<Takes<typeof judge, [string, { handler: Effect.Effect<{ score: number }> }]>>().toEqualTypeOf<true>();
    expectTypeOf<Takes<typeof judge, [string, { prompt: string }]>>().toEqualTypeOf<true>();
    expectTypeOf<Takes<typeof judge, [string, { handler: Effect.Effect<number> }]>>().toEqualTypeOf<false>();
    expectTypeOf<Takes<typeof judge, [string, { prompt: string; handler: Effect.Effect<string> }]>>().toEqualTypeOf<false>();
  });

  it("takes a workflow that returns JSON, or what its output schema says", () => {
    expectTypeOf<Takes<Workflow, [string, Input, () => Effect.Effect<{ words: number }>]>>().toEqualTypeOf<true>();
    expectTypeOf<Takes<Workflow, [string, Input & { output: typeof Schema.Date }, () => Effect.Effect<Date>]>>().toEqualTypeOf<true>();
    expectTypeOf<Takes<Workflow, [string, Input, () => Effect.Effect<Date>]>>().toEqualTypeOf<false>();
    expectTypeOf<Takes<Workflow, [string, Input, () => Effect.Effect<{ run: () => number }>]>>().toEqualTypeOf<false>();
    type WorkflowToDate = typeof workflow<typeof input, typeof input, never, Date, Date>;
    expectTypeOf<Takes<WorkflowToDate, [string, Input & { output: typeof Schema.Date }, () => Effect.Effect<Date>]>>().toEqualTypeOf<true>();
    expectTypeOf<Takes<WorkflowToDate, [string, Input & { output: typeof Schema.Date }, () => Effect.Effect<string>]>>().toEqualTypeOf<false>();
  });

  it("knows what steps answer with, what a child run is known to return, and how a step fails", () => {
    const text = step("facts", Effect.map(askAgent({ prompt: "Facts" }), ({ value }) => value));
    expectTypeOf(text).toEqualTypeOf<Activity.Activity<typeof Schema.String, typeof StepFailed>>();
    expectTypeOf(text).toExtend<Effect.Effect<string, StepFailed, WorkflowServices>>();
    expectTypeOf(step("day", { success: Schema.Date }, Effect.succeed(new Date(0)))).toExtend<Effect.Effect<Date, StepFailed, WorkflowServices>>();
    expectTypeOf(step("never", { needs: [] }, new StepError({ signature: "s", message: "m" }))).toExtend<Effect.Effect<string, StepFailed, WorkflowServices>>();
    const caught = text.pipe(Effect.catchTag("StepFailed", (failed) => Effect.succeed(failed.step)));
    expectTypeOf(caught).toExtend<Effect.Effect<string, never, WorkflowServices>>();

    const child = { factoryId: "f", title: "t", input };
    expectTypeOf(runChild("loose", article, child)).toEqualTypeOf<Effect.Effect<Schema.Json, StepFailed, WorkflowRun>>();
    const dated = workflow("dated", { version: 1, input: Topic, output: Schema.Date }, () => Effect.succeed(new Date(0)));
    expectTypeOf(runChild("dated", dated, child)).toEqualTypeOf<Effect.Effect<Date, StepFailed, WorkflowRun>>();
  });
});
