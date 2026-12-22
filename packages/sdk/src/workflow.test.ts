import { Effect, Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { agent, askAgent, command, humanReview, isWorkflow, judge, publishFile, runChild, sleep, step, StepContext, StepError, StepFailed, waitForSignal, workflow } from "./index";
import { testWorkflow } from "./testing";

const run = Effect.runPromise;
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
  it("runs steps, a judge and a review, and is replayed without asking the agent twice", () =>
    run(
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
      }),
    ));

  it("gives a step that was sent back the note and what it made before, and repeats only what followed it", () =>
    run(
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
      }),
    ));

  it("lets a workflow rework with a loop and numbered names", () =>
    run(
      Effect.gen(function* () {
        const reworked = workflow("reworked", { version: 1, input: Topic }, () =>
          Effect.gen(function* () {
            let note = "";
            for (let n = 1; n <= 3; n++) {
              const draft = yield* agent(`draft-${n}`, { prompt: `Write it. ${note}` });
              const verdict = yield* judge(`judge-${n}`, { handler: Effect.succeed(n < 3 ? { score: 95, blockers: 1, problems: [`problem ${n}`] } : { score: 80 }) });
              if (verdict.passed) return draft.value;
              note = verdict.note;
            }
            return "gave up";
          }),
        );
        const test = yield* testWorkflow(reworked, { input, agent: ({ prompt }) => prompt });
        expect(test.state()).toEqual({ status: "finished", value: "Write it. problem 2" });
      }),
    ));

  it("tries a verdict that is not one again, then fails", () =>
    run(
      Effect.gen(function* () {
        let asked = 0;
        const judged = workflow("judged", { version: 1, input: Topic }, () => judge("judge", { handler: Effect.map(askAgent({ prompt: "Judge" }), ({ value }) => value) }));
        const test = yield* testWorkflow(judged, {
          input,
          agent: () => {
            asked += 1;
            return "It is lovely";
          },
        });
        expect(asked).toBe(3);
        expect(test.state()).toMatchObject({ status: "failed", error: { signature: "no_verdict" } });
      }),
    ));

  it("waits for time, signals and child runs", () =>
    run(
      Effect.gen(function* () {
        const clip = workflow("clip", { version: 2, input: Schema.Struct({ at: Schema.Date }), output: Schema.Struct({ made: Schema.Date }) }, ({ at }) =>
          Effect.succeed({ made: at }),
        );
        const waits = workflow("waits", { version: 1, input: Topic, output: Schema.Date }, () =>
          Effect.gen(function* () {
            yield* sleep("cooldown", "3 hours");
            const reply = yield* waitForSignal("reply", Schema.Struct({ on: Schema.Date }));
            const child = yield* runChild("clip", clip, { factoryId: "clips", title: "A clip", input: { at: reply.on } });
            return child.made;
          }),
        );
        const test = yield* testWorkflow(waits, { input });
        expect(test.state()).toEqual({ status: "waiting", waitingFor: ["cooldown"] });
        expect(yield* test.passTime("2 hours")).toEqual({ status: "waiting", waitingFor: ["cooldown"] });
        expect(yield* test.passTime("1 hour")).toEqual({ status: "waiting", waitingFor: ["reply"] });
        const day = "2026-02-03T00:00:00.000Z";
        expect(yield* test.signal("reply", { on: day })).toEqual({ status: "waiting", waitingFor: ["clip"] });
        expect(test.entries().at(-1)?.wait).toEqual({ kind: "child", name: "clip", factoryId: "clips", title: "A clip", input: { at: day } });
        expect(yield* test.finishChild("clip", { made: day })).toEqual({ status: "finished", value: new Date(day) });
      }),
    ));

  it("fails with a typed StepFailed when a child run fails or a signal does not fit", () =>
    run(
      Effect.gen(function* () {
        const child = workflow("child", { version: 1, input: Topic }, () => Effect.succeed(1));
        const parent = workflow("parent", { version: 1, input: Topic }, (topic) =>
          runChild("child", child, { factoryId: "children", title: "Child", input: topic }).pipe(
            Effect.catchTag("StepFailed", (failed) => Effect.succeed(`${failed.step}: ${failed.message}`)),
          ),
        );
        const failed = yield* testWorkflow(parent, { input });
        expect(yield* failed.failChild("child", { signature: "x", message: "no luck" })).toEqual({ status: "finished", value: "child: no luck" });

        const signalled = yield* testWorkflow(workflow("signalled", { version: 1, input: Topic }, () => waitForSignal("reply", Schema.Number)), { input });
        expect(yield* signalled.signal("reply", "seven")).toMatchObject({ status: "failed", error: { signature: "value_unreadable" } });
      }),
    ));

  it("keeps values that a schema describes, and gives the same value on a replay", () =>
    run(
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
      }),
    ));

  it("runs commands and publishes files, and hands the file on as the step's artifact", () =>
    run(
      Effect.gen(function* () {
        const render = workflow("render", { version: 1, input: Topic }, (topic) =>
          step("render", { needs: ["gpu"] }, Effect.andThen(command(["render", topic.title], { stdin: "scene" }), publishFile("out.mp4"))),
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
        expect(test.state()).toMatchObject({ status: "finished", value: { uri: "memory://out.mp4" } });
      }),
    ));

  it("tells a handler which step and attempt it is", () =>
    run(
      Effect.gen(function* () {
        const facts = workflow("facts", { version: 1, input: Topic }, (_, info) =>
          Effect.map(
            step("who", StepContext.use(({ runId, step: name, attempt, idempotencyKey, feedback }) => Effect.succeed({ runId, name, attempt, idempotencyKey, back: feedback !== undefined }))),
            (who) => ({ ...who, title: info.title, passMark: info.passMark, rubric: info.rubric ?? null }),
          ),
        );
        const test = yield* testWorkflow(facts, { input, runId: "r9", title: "A title", passMark: 70, rubric: "[]" });
        expect(test.state()).toEqual({
          status: "finished",
          value: { runId: "r9", name: "who", attempt: 1, idempotencyKey: "r9/who", back: false, title: "A title", passMark: 70, rubric: "[]" },
        });
      }),
    ));

  it("reports what a test forgot to provide", () =>
    run(
      Effect.gen(function* () {
        const test = yield* testWorkflow(article, { input });
        expect(test.state()).toMatchObject({ status: "failed", error: { signature: "not_in_test", message: expect.stringContaining('"research"') } });
      }),
    ));

  it("ends a test that answers what the run does not wait for", () =>
    run(
      Effect.gen(function* () {
        const test = yield* testWorkflow(article, { input, agent: () => '{"score": 90}' });
        for (const wrong of [test.approve("aprove"), test.finishChild("clip", 1), test.sendBack("aprove", "no")]) {
          expect(Exit.isFailure(yield* Effect.exit(wrong))).toBe(true);
        }
        expect(test.state()).toEqual({ status: "waiting", waitingFor: ["approve"] });
      }),
    ));

  it("is recognised by its guard and keeps its name and version through JSON", () => {
    expect(isWorkflow(article)).toBe(true);
    expect(isWorkflow({ name: "article", version: 1 })).toBe(false);
    expect(isWorkflow(undefined)).toBe(false);
    expect(JSON.parse(JSON.stringify(article))).toMatchObject({ name: "article", version: 1 });
  });
});

describe("types", () => {
  it("refuses, at compile time, a value the journal cannot keep", () => {
    const refused = () => [
      // @ts-expect-error a Date is not JSON
      step("date", Effect.succeed(new Date(0))),
      // @ts-expect-error neither is an optional value
      step("maybe", {}, Effect.succeed<string | undefined>(undefined)),
      // @ts-expect-error nor a function inside an object
      step("function", Effect.succeed({ run: () => 1 })),
      // @ts-expect-error a schema must describe the value
      step("schema", { success: Schema.Number }, Effect.succeed("one")),
      // @ts-expect-error a judge answers with a verdict or text
      judge("judge", Effect.succeed(5)),
      // @ts-expect-error steps do not go inside steps
      step("outer", step("inner", Effect.succeed(1))),
      // @ts-expect-error a workflow's value is JSON too, unless it has an output schema
      workflow("dated", { version: 1, input: Topic }, () => Effect.succeed(new Date(0))),
    ];
    expect(refused).toBeTypeOf("function");
  });

  it("infers values and failures", () => {
    const typed = Effect.gen(function* () {
      const count: number = yield* step("count", Effect.succeed(3));
      const day: Date = yield* step("day", { success: Schema.Date }, Effect.succeed(new Date(0)));
      const list: ReadonlyArray<string> = yield* step("list", { needs: [] }, Effect.fail(new StepError({ signature: "s", message: "m" })));
      return [count, day, list] as const;
    });
    const caught: Effect.Effect<string, never, Effect.Services<typeof typed>> = typed.pipe(
      Effect.as("done"),
      Effect.catchTag("StepFailed", (failed: StepFailed) => Effect.succeed(failed.step)),
    );
    expect(Effect.isEffect(caught)).toBe(true);
  });
});
