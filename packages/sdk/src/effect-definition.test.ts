/** Workflows written as Effect writes them, `Workflow.make` and `toLayer`, and given to a factory as they are. */
import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Layer, Schedule, Schema } from "effect";
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import {
  Agent,
  askAgent,
  askJudge,
  asStepError,
  command,
  defineFactory,
  definePlugin,
  FileOf,
  ForReview,
  Needs,
  publishFile,
  Reviewed,
  RunAs,
  runChild,
  RunContext,
  StepContext,
  StepError,
  Verdict,
  Version,
  waitForSignal,
  workflow,
} from "./index";
import { buildSite, built } from "./effect-definition";
import { runWorkflow } from "./engine";
import { mustHaveCode } from "./factory";
import { memoryRun, neverUsed, replayRun, testFactory, testHost } from "./testing";

class Refused extends Schema.TaggedError<Refused>()("Refused", { code: Schema.Number }) {}

describe("a workflow made with Workflow.make and toLayer", () => {
  it.effect("runs as it is: activities, a clock, a signal, another workflow and services of its own", () =>
    Effect.gen(function* () {
      class Library extends Context.Service<Library, { readonly find: (topic: string) => Effect.Effect<string> }>()("@factorify/sdk/effect-definition.test/Library") {}
      const Clip = Workflow.make("clip", { payload: { scene: Schema.Number }, success: Schema.Struct({ at: Schema.Date }), error: Refused, idempotencyKey: ({ scene }) => `scene-${scene}` });
      const Seen = DurableDeferred.make("seen", { success: Schema.Struct({ by: Schema.String }) });
      const Film = Workflow.make("film", { payload: { topic: Schema.String }, success: Schema.String, error: Refused, idempotencyKey: ({ topic }) => topic });
      const did: Array<string> = [];
      const FilmLive = Film.toLayer(
        Effect.fnUntraced(function* ({ topic }, executionId) {
          const library = yield* Library;
          const facts = yield* Activity.make({ name: "facts", success: Schema.String, execute: Effect.tap(library.find(topic), (found) => Effect.sync(() => did.push(found))) });
          yield* DurableClock.sleep({ name: "settle", duration: "1 second" });
          const clip = yield* Clip.execute({ scene: 5 });
          const { by } = yield* DurableDeferred.await(Seen);
          return `${facts} at ${clip.at.toISOString()} by ${by} in ${executionId}`;
        }),
      );
      const films = defineFactory({ workflow: Film, layer: Layer.provide(FilmLive, Layer.succeed(Library, { find: (topic) => Effect.succeed(`facts on ${topic}`) })) });
      expect(films).toMatchObject({ id: "film", name: "Film", workflow: { name: "film", version: 1 } });

      const test = yield* testFactory(films, { input: { topic: "tides" } });
      expect(test.state()).toEqual({ status: "waiting", waitingFor: ["DurableClock/settle"] });
      expect(yield* test.passTime("1 second")).toEqual({ status: "waiting", waitingFor: ["clip/scene-5"] });
      expect(test.entries().at(-1)?.wait).toEqual({ kind: "child", name: "clip/scene-5", factoryId: "clip", title: "scene-5", input: { scene: 5 } });
      yield* test.finishChild("clip/scene-5", { at: "1970-01-01T00:00:00.000Z" });
      expect(yield* test.signal("seen", { by: "ann" })).toEqual({ status: "finished", value: "facts on tides at 1970-01-01T00:00:00.000Z by ann in run-1" });
      // It was called from the top four times.
      expect(did).toEqual(["facts on tides"]);
    }));

  it.effect("runs the same on the engine that Effect has itself", () =>
    Effect.gen(function* () {
      const Clip = Workflow.make("clip", { payload: { scene: Schema.Number }, success: Schema.Number, idempotencyKey: ({ scene }) => `${scene}` });
      const Film = Workflow.make("film", { payload: { topic: Schema.String }, success: Schema.String, error: StepError, idempotencyKey: ({ topic }) => topic }).annotate(Version, 2);
      const code = Layer.merge(
        Clip.toLayer(({ scene }) => Effect.succeed(scene * 2)),
        Film.toLayer(
          Effect.fnUntraced(function* ({ topic }) {
            const facts = yield* Activity.make({ name: "facts", success: Schema.String, error: StepError, execute: Effect.succeed(topic) }).annotate(Needs, ["gpu"]);
            return `${facts} ${yield* Clip.execute({ scene: 2 })}`;
          }),
        ),
      );
      const films = defineFactory({ workflow: Film, layer: code });
      const test = yield* testFactory(films, { input: { topic: "tides" } });
      const ours = yield* test.finishChild("clip/2", 4);
      const theirs = yield* Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(Layer.provideMerge(code, WorkflowEngine.layerMemory));
          return yield* Effect.provideContext(Film.execute({ topic: "tides" }), services);
        }),
      );
      expect(ours).toEqual({ status: "finished", value: theirs });
    }));

  it.effect("says its version by an annotation, and earlier ones keep carrying out their runs", () =>
    Effect.gen(function* () {
      const make = (version: number) => Workflow.make("film", { payload: {}, success: Schema.Number, idempotencyKey: () => "one" }).annotate(Version, version);
      const [one, two] = [make(1), make(2)];
      const films = defineFactory({ workflow: two, layer: two.toLayer(() => Effect.succeed(2)), previousWorkflows: [{ workflow: one, layer: one.toLayer(() => Effect.succeed(1)) }] });
      expect(films.workflow).toMatchObject({ name: "film", version: 2 });
      const ended = yield* Effect.forEach([films.workflow, ...(films.previousWorkflows ?? [])], (flow) =>
        Effect.gen(function* () {
          const memory = memoryRun({ workflow: flow, input: {} });
          yield* runWorkflow(flow, { journal: memory.claim(), host: testHost() });
          return memory.outcome();
        }),
      );
      expect(ended).toEqual([{ ok: true, value: 2 }, { ok: true, value: 1 }]);
    }));

  it.effect("says which code there is when the layer was made from another version", () =>
    Effect.gen(function* () {
      const Film = Workflow.make("film", { payload: {}, idempotencyKey: () => "one" });
      const films = defineFactory({ workflow: Film.annotate(Version, 2), layer: Film.toLayer(() => Effect.void) });
      const test = yield* testFactory(films, { input: {} });
      expect(test.state()).toMatchObject({ status: "failed", error: { signature: "layer_failed", message: "The layer of film@2 has no code for it. It has: film@1. Call toLayer on the definition that the factory is given, after its annotations" } });
    }));

  it.effect("undoes what it did when it fails, but not when it is annotated to stay as it is until a person looks", () =>
    Effect.gen(function* () {
      const undone: Array<string> = [];
      const ended = yield* Effect.forEach([false, true], (stays) =>
        Effect.gen(function* () {
          const Film = Workflow.make("film", { payload: {}, success: Schema.Void, error: Refused, idempotencyKey: () => "one" }).annotate(Workflow.SuspendOnFailure, stays);
          const layer = Film.toLayer(() =>
            Effect.gen(function* () {
              yield* Activity.make({ name: "rent", success: Schema.String, execute: Effect.succeed("room") }).pipe(
                Film.withCompensation((room) => Effect.asVoid(Activity.make({ name: "hand-back", execute: Effect.sync(() => undone.push(`${room} ${stays}`)).pipe(Effect.asVoid) }))),
              );
              yield* Activity.make({ name: "pay", error: Refused, execute: new Refused({ code: 402 }) });
            }),
          );
          const test = yield* testFactory(defineFactory({ workflow: Film, layer }), { input: {} });
          return test.state();
        }),
      );
      expect(undone).toEqual(["room false"]);
      expect(ended).toMatchObject([{ status: "failed", error: { signature: "Refused", failure: { code: 402 } } }, { status: "failed", error: { signature: "Refused" } }]);
    }));

  it("must be given with its layer", () => {
    const Film = Workflow.make("film", { payload: {}, idempotencyKey: () => "one" });
    // `defineFactory` asks this for a vertical in plain JavaScript. In TypeScript the types refuse it before.
    expect(() => mustHaveCode(Film)).toThrow('The workflow "film" is made with Workflow.make, so its factory needs its code too: layer: film.toLayer(...)');
  });

  it("is data for the control plane, which never builds the layer", () => {
    let built = 0;
    const Writer = Agent("writer");
    const Film = Workflow.make("film", { payload: { topic: Schema.String }, success: FileOf("video/mp4"), error: StepError, idempotencyKey: ({ topic }) => topic }).annotate(Version, 3);
    const layer = Layer.unwrap(Effect.sync(() => ((built += 1), Film.toLayer(() => new StepError({ signature: "no", message: "no" })))));
    const films = defineFactory({ workflow: Film, layer, agents: [Writer], settings: { tone: Schema.Literals(["direct", "dry"]) }, arms: { dry: { settings: { tone: "dry" }, agents: { writer: { model: "small" } } } } });
    const { factories: [factory], arms } = definePlugin({ id: "films", factories: [films] });
    expect(factory).toMatchObject({ id: "film", outputType: "video/mp4", workflow: { name: "film", version: 3 }, agents: [{ name: "writer" }] });
    expect(arms).toEqual([{ id: "film-dry", slug: "dry", status: "active", factoryId: "film", configJson: '{"agents":{"writer":{"model":"small"}},"tone":"dry"}' }]);
    expect(factory?.schemas).toMatchObject({ input: { schema: { required: ["topic"] } }, settings: { schema: { required: ["tone"] } } });
    expect(built).toBe(0);
  });
});

describe("an activity", () => {
  it.effect("has the worker's tools, and says by annotations what it needs and how long it may take", () =>
    Effect.gen(function* () {
      const Writer = Agent("writer");
      const asked: Array<ReadonlyArray<string>> = [];
      const Film = Workflow.make("film", { payload: {}, success: FileOf("text/markdown"), error: StepError, idempotencyKey: () => "one" });
      const layer = Film.toLayer(() =>
        Effect.gen(function* () {
          const draft = yield* Activity.make({
            name: "draft",
            success: Schema.String,
            error: StepError,
            execute: Effect.gen(function* () {
              const { idempotencyKey, addCost } = yield* StepContext;
              yield* addCost({ millicents: 7, providerId: "p" });
              const { value } = yield* askAgent({ agent: Writer, prompt: "Write" });
              return `${value} ${idempotencyKey}`;
            }),
          }).annotate(Needs, ["gpu", Writer]);
          return yield* Activity.make({ name: "publish", success: FileOf("text/markdown"), error: StepError, execute: Effect.andThen(command(["tee", "a.md"], { stdin: draft }), publishFile("a.md")) });
        }),
      );
      const films = defineFactory({ workflow: Film, layer, agents: [Writer], arms: { other: { agents: { writer: { instanceId: "codex" } } } } });
      const stdin: Array<string | undefined> = [];
      const test = yield* testFactory(films, {
        input: {},
        agent: { writer: "Text" },
        command: (ran) => (stdin.push(ran.stdin), ""),
        takeRoom: (needs) => Effect.sync(() => (asked.push(needs), "taken" as const)),
      });
      expect(test.state()).toMatchObject({ status: "finished", value: { uri: "memory://a.md" } });
      expect(stdin).toEqual(["Text run-1/draft"]);
      // By what the arm sets of the agent.
      expect(asked).toEqual([["gpu", "agent:codex"], []]);
      expect(test.entries()[0]).toMatchObject({ kind: "step", costMillicents: 7, agents: [{ agent: "writer", instanceId: "codex" }] });
    }));

  /** One activity that ends like this, in a run of its own. */
  const alone = <A, E>(activity: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance>, maxAttempts = 3) => {
    const Film = Workflow.make("film", { payload: {}, success: Schema.String, idempotencyKey: () => "one" });
    const layer = Film.toLayer(() =>
      activity.pipe(
        Effect.map((value) => JSON.stringify(value)),
        Effect.catch((error) => Effect.succeed(`caught ${JSON.stringify(error)}`)),
      ),
    );
    return testFactory(defineFactory({ workflow: Film, layer }), { input: {}, maxAttempts });
  };

  it.effect("is tried again later when its failure says that it may pass, and is caught by type when no try is left", () =>
    Effect.gen(function* () {
      let tries = 0;
      const busy = Effect.suspend(() => ((tries += 1), new StepError({ signature: "busy", message: "Come back later", retryable: true })));
      const test = yield* alone(Activity.make({ name: "pay", success: Schema.Null, error: StepError, execute: busy }));
      expect(tries).toBe(3);
      expect(test.state()).toEqual({ status: "finished", value: 'caught {"_tag":"StepError","signature":"busy","message":"Come back later","retryable":true,"step":"pay"}' });
      expect(test.entries()).toMatchObject([{ name: "pay", outcome: { ok: false, error: { signature: "busy", message: "Come back later" } } }]);
    }));

  it.effect("can say any failure as a StepError, which keeps its name and whether it may pass", () =>
    Effect.gen(function* () {
      class Busy extends Schema.TaggedError<Busy>()("Busy", { retryable: Schema.Boolean }) {}
      let tries = 0;
      const busy = Effect.suspend(() => ((tries += 1), new Busy({ retryable: true })));
      const test = yield* alone(Activity.make({ name: "pay", success: Schema.Null, error: StepError, execute: Effect.catchCause(busy, asStepError) }));
      expect(tries).toBe(3);
      expect(test.state()).toEqual({ status: "finished", value: 'caught {"_tag":"StepError","signature":"Busy","message":"Busy","retryable":true,"step":"pay"}' });
    }));

  it.live("is stopped when its time is up by Effect's own timeout, and says what that comes to", () =>
    Effect.gen(function* () {
      const late = () => Effect.fail(new Refused({ code: 408 }));
      const slow = Activity.make({ name: "slow", success: Schema.Null, error: Refused, execute: Effect.never.pipe(Effect.timeoutOrElse({ duration: "20 millis", orElse: late })) });
      expect((yield* alone(slow)).state()).toEqual({ status: "finished", value: 'caught {"_tag":"Refused","code":408}' });
    }));

  it.effect("keeps a failure of its own type, readable in the journal and the same on a replay", () =>
    Effect.gen(function* () {
      const Film = Workflow.make("film", { payload: {}, success: Schema.Number, idempotencyKey: () => "one" });
      const Go = DurableDeferred.make("go");
      const layer = Film.toLayer(() =>
        Activity.make({ name: "ask", success: Schema.Number, error: Refused, execute: new Refused({ code: 402 }) }).pipe(
          Effect.catchTag("Refused", ({ code }) => Effect.succeed(code)),
          Effect.tap(DurableDeferred.await(Go)),
        ),
      );
      const test = yield* testFactory(defineFactory({ workflow: Film, layer }), { input: {} });
      expect(test.entries()[0]?.outcome).toEqual({ ok: false, error: { signature: "Refused", message: "Refused", failure: { _tag: "Refused", code: 402 } } });
      expect(yield* test.signal("go", null)).toEqual({ status: "finished", value: 402 });
    }));

  it.effect("has one idempotency key for all the tries of Activity.retry", () =>
    Effect.gen(function* () {
      const keys: Array<string> = [];
      const Film = Workflow.make("film", { payload: {}, success: Schema.Number, error: Refused, idempotencyKey: () => "one" });
      const layer = Film.toLayer(() =>
        Activity.make({
          name: "pay",
          success: Schema.Number,
          error: Refused,
          execute: StepContext.use(({ idempotencyKey }) => (keys.push(idempotencyKey) < 2 ? new Refused({ code: 1 }) : Effect.succeed(keys.length))),
        }).pipe(Activity.retry({ schedule: Schedule.spaced("1 minute") })),
      );
      const test = yield* testFactory(defineFactory({ workflow: Film, layer }), { input: {} });
      expect(yield* test.passTime("1 minute")).toEqual({ status: "finished", value: 2 });
      expect(keys).toEqual(["run-1/pay", "run-1/pay"]);
    }));

  it.effect("is a verdict on the work when its success is Verdict", () =>
    Effect.gen(function* () {
      const Critic = Agent("critic");
      const Film = Workflow.make("film", { payload: {}, success: Schema.String, error: StepError, idempotencyKey: () => "one" });
      const layer = Film.toLayer(() =>
        Activity.make({ name: "check", success: Verdict, error: StepError, execute: askJudge({ agent: Critic, by: "criterion", prompt: "Judge it" }) })
          .annotate(Needs, [Critic])
          .pipe(Effect.map(({ note }) => note)),
      );
      const films = defineFactory({ workflow: Film, layer, agents: [Critic], rubric: { passMark: 80, criteria: { clear: { label: "Clear" }, true: { label: "True", blocker: true } } } });
      const critic = (score: number, passed: boolean) => ({ criteria: [{ id: "clear", score, passed: true, evidence: "" }, { id: "true", score, passed, evidence: "No source" }] });
      const well = yield* testFactory(films, { input: {}, agent: { critic: critic(90, true) } });
      expect(well.state()).toMatchObject({ status: "finished" });
      expect(well.entries()[0]).toMatchObject({ kind: "eval", score: 90, blockers: 0 });
      const badly = yield* testFactory(films, { input: {}, agent: { critic: critic(60, false) } });
      expect(badly.state()).toMatchObject({ status: "failed", error: { signature: "below_pass_mark" } });
      expect(neverUsed(films)).toEqual([]);
    }));
});

describe("a deferred", () => {
  const Approval = DurableDeferred.make("approve", { success: Reviewed });

  it.effect("is a review when its success is Reviewed, with what the reviewer sees given beside it", () =>
    Effect.gen(function* () {
      const Writer = Agent("writer");
      const Film = Workflow.make("film", { payload: {}, success: Schema.String, error: StepError, idempotencyKey: () => "one" });
      const layer = Film.toLayer(() =>
        Effect.gen(function* () {
          const draft = yield* Activity.make({ name: "draft", success: Schema.String, error: StepError, execute: Effect.map(askAgent({ agent: Writer, prompt: "Write" }), ({ value }) => value) }).annotate(Needs, [Writer]);
          const { by, note = "" } = yield* DurableDeferred.await(Approval).pipe(Effect.provideService(ForReview, { show: { draft }, rewindTo: "draft", page: "film" }));
          return `${draft} ${by} ${note}`;
        }),
      );
      const films = defineFactory({ workflow: Film, layer, agents: [Writer] });
      let drafts = 0;
      const test = yield* testFactory(films, { input: {}, agent: { writer: () => `Draft ${(drafts += 1)}` } });
      expect(test.entries().at(-1)).toMatchObject({ kind: "review", wait: { kind: "review", name: "approve", show: { draft: "Draft 1" }, rewindTo: "draft", page: "film" } });
      yield* test.sendBack("draft", "More salt");
      expect(test.asked().at(-1)?.prompt).toContain("More salt");
      expect(yield* test.approve("approve", { by: "ann", note: "Good" })).toEqual({ status: "finished", value: "Draft 2 ann Good" });
      // The rule of the factory passes it too.
      const auto = yield* testFactory({ ...films, approvalMode: "auto_approve" }, { input: {}, agent: { writer: "Text" } });
      expect(auto.state()).toMatchObject({ status: "finished", value: "Text system:auto_approve Approved by the factory's rule" });
    }));

  it.effect("refuses a value that does not fit to whoever sends it, and says which wait it was when only the code can tell", () =>
    Effect.gen(function* () {
      const Even = Schema.Number.pipe(Schema.check(Schema.makeFilter((n) => n % 2 === 0)));
      const Count = DurableDeferred.make("count", { success: Schema.Struct({ of: Even }) });
      const Film = Workflow.make("film", { payload: {}, success: Schema.Number, idempotencyKey: () => "one" });
      const films = defineFactory({ workflow: Film, layer: Film.toLayer(() => Effect.map(DurableDeferred.await(Count), (count) => count.of)) });
      const memory = memoryRun({ workflow: films.workflow, input: {} });
      const go = Effect.suspend(() => runWorkflow(films.workflow, { journal: memory.claim(), host: testHost() }));
      yield* go;
      expect(memory.signal("count", { of: "two" })).toContain('at ["of"]');
      expect(memory.status()).toBe("waiting");
      memory.signal("count", { of: 3 });
      yield* go;
      expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "value_unreadable", step: "count" } });
      // Run again, it asks for another one.
      memory.rerun();
      yield* go;
      expect(memory.waitingFor()).toEqual(["count"]);
    }));
});

describe("another workflow's execute", () => {
  const Clip = Workflow.make("clip", { payload: { scene: Schema.Number }, success: Schema.String, error: Refused, idempotencyKey: ({ scene }) => `scene (${scene})` }).annotate(RunAs, { factoryId: "clips" });
  const films = () => {
    const Film = Workflow.make("film", { payload: {}, success: Schema.String, error: Refused, idempotencyKey: () => "one" });
    return defineFactory({
      workflow: Film,
      layer: Film.toLayer(() => Clip.execute({ scene: 1 }).pipe(Effect.provideService(RunAs, { title: "Opening", armId: "clips-warm", parentClosePolicy: "abandon" }))),
    });
  };

  it.effect("is a child run of the factory, title and arm that annotations and the caller say", () =>
    Effect.gen(function* () {
      const test = yield* testFactory(films(), { input: {} });
      const [child] = test.entries();
      // The key is no name that an entry can have, so its hash is there instead.
      expect(child?.name).toMatch(/^clip\/[0-9a-f]{32}$/);
      expect(child?.wait).toMatchObject({ kind: "child", factoryId: "clips", title: "Opening", armId: "clips-warm", parentClosePolicy: "abandon", input: { scene: 1 } });
      expect(yield* test.finishChild(child?.name ?? "", "clip.mp4")).toEqual({ status: "finished", value: "clip.mp4" });
    }));

  // @spec INV-DISPATCH-118
  it.effect("is put in the workspace that the caller names, and left to that of its parent when the caller names none", () =>
    Effect.gen(function* () {
      const Film = Workflow.make("film", { payload: {}, success: Schema.Array(Schema.String), error: Refused, idempotencyKey: () => "one" });
      const clip = (scene: number, workspaceId?: string) => Clip.execute({ scene }).pipe(Effect.provideService(RunAs, { title: `Scene ${scene}`, ...(workspaceId === undefined ? {} : { workspaceId }) }));
      const film = defineFactory({ workflow: Film, layer: Film.toLayer(() => Effect.all([clip(1), clip(2, "south")])) });
      const test = yield* testFactory(film, { input: {} });
      const [same] = test.entries();
      expect(same?.wait).toEqual({ kind: "child", name: same?.name, factoryId: "clips", title: "Scene 1", input: { scene: 1 } });
      yield* test.finishChild(same?.name ?? "", "same.mp4");
      const [, other] = test.entries();
      expect(other?.wait).toEqual({ kind: "child", name: other?.name, factoryId: "clips", title: "Scene 2", input: { scene: 2 }, workspaceId: "south" });
      expect(yield* test.finishChild(other?.name ?? "", "south.mp4")).toEqual({ status: "finished", value: ["same.mp4", "south.mp4"] });
    }));

  it.effect("fails with the child's own error, which the run then fails with, and with a defect when it was no failure of its code", () =>
    Effect.gen(function* () {
      const clips = defineFactory({ workflow: Clip, layer: Clip.toLayer(({ scene }) => new Refused({ code: scene })) });
      const child = yield* testFactory(clips, { input: { scene: 402 } });
      const failed = child.state();
      expect(failed).toEqual({ status: "failed", error: { signature: "Refused", message: "Refused", failure: { _tag: "Refused", code: 402 } } });
      const test = yield* testFactory(films(), { input: {} });
      const name = test.entries()[0]?.name ?? "";
      const error = failed.status === "failed" ? failed.error : { signature: "", message: "" };
      // It says which child that was.
      expect(yield* test.failChild(name, error)).toEqual({ status: "failed", error: { ...error, step: name } });
      const other = yield* testFactory(films(), { input: {} });
      expect(yield* other.failChild(name, { signature: "child_cancelled", message: "It was cancelled" })).toMatchObject({ status: "failed", error: { signature: "child_cancelled", step: name } });
    }));

  it.effect("is the same child when it is asked for twice, also at the same time", () =>
    Effect.gen(function* () {
      const Scene = Workflow.make("scene", { payload: { n: Schema.Number }, success: Schema.String, idempotencyKey: ({ n }) => `${n}` });
      const Film = Workflow.make("film", { payload: {}, success: Schema.Array(Schema.String), idempotencyKey: () => "one" });
      const layer = Film.toLayer(() =>
        Effect.gen(function* () {
          const [first, second] = yield* Effect.all([Scene.execute({ n: 1 }), Scene.execute({ n: 1 })], { concurrency: 2 });
          return [first, second, yield* Scene.execute({ n: 1 })];
        }),
      );
      const test = yield* testFactory(defineFactory({ workflow: Film, layer }), { input: {} });
      expect(test.state()).toEqual({ status: "waiting", waitingFor: ["scene/1"] });
      expect(yield* test.finishChild("scene/1", "clip")).toEqual({ status: "finished", value: ["clip", "clip", "clip"] });
      expect(test.entries()).toHaveLength(1);
    }));

  it.effect("is a mistake when it is asked for twice as two different runs, which would both be the first", () =>
    Effect.gen(function* () {
      const Film = Workflow.make("film", { payload: {}, success: Schema.Array(Schema.String), error: Refused, idempotencyKey: () => "one" });
      const by = (armId: string) => Clip.execute({ scene: 1 }).pipe(Effect.provideService(RunAs, { armId }));
      const layer = Film.toLayer(() => Effect.all([by("clips-warm"), by("clips-cold")], { concurrency: 2 }));
      const test = yield* testFactory(defineFactory({ workflow: Film, layer }), { input: {} });
      expect(test.state()).toEqual({
        status: "failed",
        error: {
          signature: "workflow_mistake",
          message:
            'clip is executed twice with the idempotency key "scene (1)", but not with the same RunAs. They are one run, so the second would be given what the first made: have the key say what differs',
        },
      });
    }));

  it.effect("is also what runChild starts, from a workflow of ours", () =>
    Effect.gen(function* () {
      const clips = defineFactory({ workflow: Clip, id: "clips", layer: Clip.toLayer(({ scene }) => Effect.succeed(`clip ${scene}`)) });
      const parent = workflow("parent", { version: 1, input: Schema.Null, output: Schema.String }, () => runChild("one", clips, { title: "One", input: { scene: 1 } }));
      const test = yield* testFactory(defineFactory({ workflow: parent }), { input: null });
      expect(test.entries()[0]?.wait).toMatchObject({ kind: "child", factoryId: "clips", input: { scene: 1 } });
      expect(yield* test.finishChild("one", "clip 1")).toEqual({ status: "finished", value: "clip 1" });
    }));

  it.effect("cannot be left to itself or polled, and an activity cannot be inside another", () =>
    Effect.gen(function* () {
      const mistakes = yield* Effect.forEach(
        [
          Effect.asVoid(Clip.execute({ scene: 1 }, { discard: true })),
          Effect.asVoid(Clip.poll("run-2")),
          Activity.make({ name: "outer", execute: Activity.make({ name: "inner", execute: Effect.void }) }),
        ],
        (code) => {
          const Film = Workflow.make("film", { payload: {}, idempotencyKey: () => "one" });
          return Effect.map(testFactory(defineFactory({ workflow: Film, layer: Film.toLayer(() => code) }), { input: {} }), (test) => test.state());
        },
      );
      expect(mistakes).toMatchObject([
        { status: "failed", error: { signature: "workflow_mistake", message: "clip.execute with discard is not available here: a run that goes on by itself is started from a step" } },
        { status: "failed", error: { signature: "workflow_mistake", message: "Polling another run is not available here" } },
        { status: "failed", error: { signature: "workflow_mistake", message: '"inner" is inside a step. Steps and waits belong in the workflow, between steps: in one, only a DurableClock and the execute of another workflow can wait' } },
      ]);
    }));
});

describe("what the run gives the code", () => {
  const Look = { tone: Schema.Literals(["direct", "dry"]), words: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(300))) };
  const Film = Workflow.make("film", { payload: {}, success: Schema.String, idempotencyKey: () => "one" });
  const films = defineFactory({
    workflow: Film,
    layer: Film.toLayer(() =>
      Effect.gen(function* () {
        const { title, settings } = yield* RunContext;
        const { tone, words } = yield* settings(Look);
        return `${title}: ${tone} ${words}`;
      }),
    ),
    settings: Look,
    arms: { direct: { settings: { tone: "direct" } }, dry: { settings: { tone: "dry", words: 100 } } },
  });

  it.effect("is the title and what its arm sets, checked before the code begins", () =>
    Effect.gen(function* () {
      const states = yield* Effect.forEach(["direct", "dry"] as const, (arm) => Effect.map(testFactory(films, { arm, title: "Tides", input: {} }), (test) => test.state()));
      expect(states).toEqual([{ status: "finished", value: "Tides: direct 300" }, { status: "finished", value: "Tides: dry 100" }]);
      const memory = memoryRun({ workflow: films.workflow, input: {}, arm: { tone: "bold" }, armId: "film-bold" });
      yield* runWorkflow(films.workflow, { journal: memory.claim(), host: testHost() });
      expect(memory.outcome()).toMatchObject({ ok: false, error: { signature: "arm_malformed", message: 'The arm "film-bold" does not fit film@1: "tone" is "bold". Expected "direct" | "dry"' } });
      expect(neverUsed(films)).toEqual([]);
    }));

  it.effect("does not include the tools between activities, and the run says so", () =>
    Effect.gen(function* () {
      const layer = Film.toLayer(() => Effect.orDie(command(["ls"])));
      const test = yield* testFactory(defineFactory({ workflow: Film, layer }), { input: {} });
      expect(test.state()).toMatchObject({ status: "failed", error: { signature: "workflow_mistake", message: "StepContext, and so command, askAgent and publishFile, is only there inside an Activity or a step" } });
    }));

  it.effect("lets steps and waits of ours stand beside those of Effect", () =>
    Effect.gen(function* () {
      const Mixed = Workflow.make("mixed", { payload: {}, success: Schema.String, error: Schema.Union([StepError, Refused]), idempotencyKey: () => "one" });
      const layer = Mixed.toLayer(() => Effect.orDie(waitForSignal("go", Schema.String)));
      const test = yield* testFactory(defineFactory({ workflow: Mixed, layer }), { input: {} });
      expect(yield* test.signal("go", "on")).toEqual({ status: "finished", value: "on" });
    }));
});

describe("a run that fails with a failure of the author's own", () => {
  it.effect("says which activity that came from, the last one that failed with it", () =>
    Effect.gen(function* () {
      const Film = Workflow.make("film", { payload: {}, success: Schema.Void, error: Refused, idempotencyKey: () => "one" });
      const refuse = (name: string, code: number) => Activity.make({ name, error: Refused, execute: Effect.fail(new Refused({ code })) });
      const layer = Film.toLayer(() =>
        Effect.gen(function* () {
          yield* Effect.ignore(refuse("first", 402));
          yield* Effect.ignore(refuse("second", 402));
          yield* Effect.ignore(refuse("third", 500));
          return yield* new Refused({ code: 402 });
        }),
      );
      const test = yield* testFactory(defineFactory({ workflow: Film, layer }), { input: {} });
      expect(test.state()).toEqual({ status: "failed", error: { signature: "Refused", message: "Refused", step: "second", failure: { _tag: "Refused", code: 402 } } });
    }));
});

describe("an agent that is asked in a test", () => {
  const Writer = Agent("writer");
  const asks = (needs: ReadonlyArray<string | Agent>) => {
    const Film = Workflow.make("film", { payload: {}, success: Schema.String, error: StepError, idempotencyKey: () => "one" });
    const draft = Activity.make({ name: "draft", success: Schema.String, error: StepError, execute: Effect.map(askAgent({ agent: Writer, prompt: "Write" }), ({ value }) => value) });
    return defineFactory({ workflow: Film, layer: Film.toLayer(() => draft.annotate(Needs, needs)), agents: [Writer], arms: { plain: {}, other: { agents: { writer: { instanceId: "codex" } } } } });
  };

  it.effect("is one that the activity says it needs, or no worker would keep a place for it", () =>
    Effect.gen(function* () {
      const agent = { writer: "A draft" };
      const without = yield* testFactory(asks(["gpu"]), { input: {}, agent });
      expect(without.state()).toMatchObject({
        status: "failed",
        error: { signature: "needs_agent", message: 'Step "draft" asks the agent "writer" and does not say that it needs it. Name the agent there: .annotate(Needs, [Writer]), or needs: [Writer]' },
      });
      for (const needs of [[Writer], ["agent"], ["agent:claude"]]) {
        expect((yield* testFactory(asks(needs), { input: {}, agent })).state()).toEqual({ status: "finished", value: "A draft" });
      }
      // An arm may give it to somebody else.
      expect((yield* testFactory(asks([Writer]), { arm: "other", input: {}, agent })).state()).toEqual({ status: "finished", value: "A draft" });
      expect((yield* testFactory(asks(["agent:claude"]), { arm: "other", input: {}, agent })).state()).toMatchObject({ error: { signature: "needs_agent" } });
    }));
});

describe("the layers of workflows", () => {
  class Counter extends Context.Service<Counter, { readonly name: string }>()("@factorify/sdk/effect-definition.test/Counter") {}
  const One = Workflow.make("one", { payload: {}, success: Schema.String, idempotencyKey: () => "one" });
  const Two = Workflow.make("two", { payload: {}, success: Schema.String, idempotencyKey: () => "two" });
  const code = () => Effect.map(Counter, ({ name }) => name);

  it.effect("are built once for all runs of all workflows that share them, and closed with the scope they were built in", () =>
    Effect.gen(function* () {
      const log: Array<string> = [];
      const CounterLive = Layer.effect(Counter, Effect.acquireRelease(Effect.sync(() => (log.push("open"), { name: "shared" })), () => Effect.sync(() => log.push("closed"))));
      const factories = [defineFactory({ workflow: One, layer: Layer.provide(One.toLayer(code), CounterLive) }), defineFactory({ workflow: Two, layer: Layer.provide(Two.toLayer(code), CounterLive) })];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const site = yield* buildSite;
          for (const { workflow: flow } of factories) {
            const ready = yield* built(flow, site);
            for (const runId of ["a", "b"]) {
              const memory = memoryRun({ workflow: ready, input: {}, runId });
              yield* runWorkflow(ready, { journal: memory.claim(), host: testHost() });
              expect(memory.outcome()).toEqual({ ok: true, value: "shared" });
            }
          }
          expect(log).toEqual(["open"]);
        }),
      );
      expect(log).toEqual(["open", "closed"]);
    }));

  it.effect("fail by themselves, without a run", () =>
    Effect.gen(function* () {
      const layer = Layer.provide(One.toLayer(code), Layer.effect(Counter, new Refused({ code: 1 })));
      const { workflow: flow } = defineFactory({ workflow: One, layer });
      const failed = yield* Effect.flip(Effect.scoped(Effect.flatMap(buildSite, (site) => built(flow, site))));
      expect(failed).toMatchObject({ _tag: "LayerFailed", workflow: "one@1", message: "The layer of one@1 could not be built: Refused" });
    }));

  it.effect("can be others in a test", () =>
    Effect.gen(function* () {
      const live = One.toLayer(code);
      const factory = defineFactory({ workflow: One, layer: Layer.provide(live, Layer.effect(Counter, new Refused({ code: 1 }))) });
      const test = yield* testFactory(factory, { input: {}, layer: Layer.provide(live, Layer.succeed(Counter, { name: "fake" })) });
      expect(test.state()).toEqual({ status: "finished", value: "fake" });
    }));

  it.effect("are built for a replay too", () =>
    Effect.gen(function* () {
      const { workflow: flow } = defineFactory({ workflow: One, layer: Layer.provide(One.toLayer(code), Layer.succeed(Counter, { name: "x" })) });
      expect(yield* replayRun(flow, { input: {}, entries: [] })).toEqual({ fits: true });
      expect(yield* replayRun(flow, { input: {}, entries: [{ name: "gone", kind: "step", finishedSeq: 1, outcome: { ok: true, value: 1 } }] })).toMatchObject({ fits: false, leftOut: "gone" });
    }));

  it.effect("are none for a workflow of ours", () =>
    Effect.gen(function* () {
      const plain = workflow("plain", { version: 1, input: Schema.Null }, () => Effect.succeed(1));
      expect(yield* Effect.scoped(Effect.flatMap(buildSite, (site) => built(plain, site)))).toBe(plain);
    }));
});
