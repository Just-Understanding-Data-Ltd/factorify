/** The workflows of a worker: which it has, which it cannot carry out yet, and changed code that takes the place of what was there. */
import { Context, Deferred, Effect, Fiber, Layer, Schedule, Schema } from "effect";
import { Workflow } from "effect/workflow";
import { describe, expect, it } from "vitest";
import { runWorkflow } from "./engine";
import { type AnyWorkflow, defineFactory, RunContext, workflow } from "./index";
import { workflowRegistry } from "./registry";
import { memoryRun, testHost } from "./testing";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
class Refused extends Schema.TaggedError<Refused>()("Refused", { code: Schema.Number }) {}
class Library extends Context.Service<Library, { readonly name: string }>()("@factorify/sdk/registry.test/Library") {}

const make = (name: string) => Workflow.make(name, { payload: {}, success: Schema.String, idempotencyKey: () => name });
const Film = make("film");
const Clip = make("clip");
const FILM = { name: "film", version: 1 };
const nameOfLibrary = () => Effect.map(Library, ({ name }) => name);
/** Often enough for a test. */
const again = Schedule.max([Schedule.spaced("5 millis"), Schedule.forever]);

/** A library that writes down when it is opened and closed. */
const libraryIn = (log: Array<string>, name: string) =>
  Layer.effect(Library, Effect.acquireRelease(Effect.sync(() => (log.push(`open ${name}`), { name })), () => Effect.sync(() => void log.push(`close ${name}`))));
const filmWith = <E>(library: Layer.Layer<Library, E>) => defineFactory({ workflow: Film, layer: Layer.provide(Film.toLayer(nameOfLibrary), library) }).workflow;

const carryOut = (workflow: AnyWorkflow | undefined) =>
  Effect.gen(function* () {
    if (workflow === undefined) return yield* Effect.die("There is no such workflow");
    const memory = memoryRun({ workflow, input: {}, runId: "run_1" });
    yield* runWorkflow(workflow, { journal: memory.claim(), host: testHost() });
    return memory.outcome();
  });
const until = (check: () => boolean) => Effect.gen(function* () {
  while (!check()) yield* Effect.sleep("2 millis");
}).pipe(Effect.timeout("5 seconds"));

describe("the workflows of a worker", () => {
  // @spec INV-WF-025
  it("are found by name and version, and two that are the same are refused", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const ours = (version: number, value: number) => workflow("w", { version, input: Schema.Null }, () => Effect.succeed(value));
          const [one, two, copy] = [ours(1, 1), ours(2, 2), ours(2, 3)];
          const registry = yield* workflowRegistry([one, two, one]);
          expect(registry.keys()).toEqual(["w@1", "w@2"]);
          expect(registry.find({ name: "w", version: 2 })).toBe(two);
          expect(registry.find({ name: "w", version: 3 })).toBeUndefined();
          const twice = { message: "Two workflows are w@2. Rename one, or raise its version" };
          expect(yield* Effect.flip(workflowRegistry([two, copy]))).toMatchObject(twice);
          // Changed code takes the place of what was there, or nothing does.
          expect(yield* Effect.flip(registry.renew([two, copy], Effect.void))).toMatchObject(twice);
          expect(registry.find({ name: "w", version: 2 })).toBe(two);
          yield* registry.renew([copy], Effect.void);
          expect([1, 2].map((version) => registry.find({ name: "w", version }))).toEqual([one, copy]);
        }),
      ),
    ));
});

describe("two factories that share a workflow", () => {
  // @spec INV-WF-157
  it("have it carried out by one, whose layer is built once and closed with the worker", () =>
    run(
      Effect.gen(function* () {
        const log: Array<string> = [];
        const layer = Layer.provide(Film.toLayer(nameOfLibrary), libraryIn(log, "one"));
        const settings = { tone: Schema.String };
        const workflows = ["fast", "slow"].map((id) => defineFactory({ id, workflow: Film, layer, settings: { ...settings }, arms: { plain: { settings: { tone: "dry" } } } }).workflow);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const registry = yield* workflowRegistry(workflows);
            expect(registry.keys()).toEqual(["film@1"]);
            expect(log).toEqual(["open one"]);
          }),
        );
        expect(log).toEqual(["open one", "close one"]);
      }),
    ));

  it("are told which part of it they do not share", () =>
    run(
      Effect.gen(function* () {
        const layer = Layer.provide(Film.toLayer(nameOfLibrary), Layer.succeed(Library, { name: "one" }));
        const one = defineFactory({ workflow: Film, layer }).workflow;
        const failed = (other: AnyWorkflow) => Effect.map(Effect.flip(Effect.scoped(workflowRegistry([one, other]))), ({ message }) => message);
        expect(yield* failed(defineFactory({ workflow: Film, layer: Layer.fresh(layer) }).workflow)).toBe("Two factories share film@1, but not its layer. Give both the same one, or give one a workflow of its own");
        const withTone = Film.toLayer(() => Effect.map(Effect.flatMap(RunContext, ({ settings }) => settings({ tone: Schema.String })), ({ tone }) => tone));
        expect(yield* failed(defineFactory({ workflow: Film, layer: withTone, settings: { tone: Schema.String }, arms: { dry: { settings: { tone: "dry" } } } }).workflow)).toContain("not its layer and settings.tone.");
        expect(yield* failed(defineFactory({ workflow: make("film"), layer }).workflow)).toBe("Two workflows are film@1. Rename one, or raise its version");
      }),
    ));
});

describe("changed code", () => {
  // @spec INV-WF-158
  it("takes the place of what was there, whose layer is closed after the last run that uses it", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const log: Array<string> = [];
          const began = yield* Deferred.make<void>();
          const goOn = yield* Deferred.make<void>();
          const slow = Film.toLayer(() => Effect.gen(function* () {
            yield* Deferred.succeed(began, undefined);
            yield* Deferred.await(goOn);
            return (yield* Library).name;
          }));
          const registry = yield* workflowRegistry([defineFactory({ workflow: Film, layer: Layer.provide(slow, libraryIn(log, "old")) }).workflow]);
          const underWay = yield* Effect.forkChild(carryOut(registry.find(FILM)));
          yield* Deferred.await(began);

          expect(yield* registry.renew([filmWith(libraryIn(log, "new"))], Effect.succeed("told"))).toBe("told");
          expect(yield* carryOut(registry.find(FILM))).toEqual({ ok: true, value: "new" });
          expect(log).toEqual(["open old", "open new"]);
          yield* Deferred.succeed(goOn, undefined);
          expect(yield* Fiber.join(underWay)).toEqual({ ok: true, value: "old" });
          yield* until(() => log.length === 3);
          expect(log).toEqual(["open old", "open new", "close old"]);
        }),
      ),
    ));

  it("changes nothing when it cannot be built, has no code for its workflow, or is refused", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const log: Array<string> = [];
          const registry = yield* workflowRegistry([filmWith(libraryIn(log, "old"))]);
          const before = registry.find(FILM);
          const messageOf = <E extends { readonly message: string }>(failing: Effect.Effect<void, E>) => Effect.map(Effect.flip(failing), ({ message }) => message);

          expect(yield* messageOf(registry.renew([filmWith(Layer.effect(Library, new Refused({ code: 1 })))], Effect.void))).toBe("The layer of film@1 could not be built: Refused");
          // The code from before is not taken for its own.
          const forgotten = defineFactory({ workflow: Film, layer: Clip.toLayer(() => Effect.succeed("clip")) }).workflow;
          expect(yield* messageOf(registry.renew([forgotten], Effect.void))).toMatch(/^The layer of film@1 has no code for it. It has: clip@1/);
          expect(yield* messageOf(registry.renew([filmWith(libraryIn(log, "new"))], Effect.fail({ message: "refused" })))).toBe("refused");
          yield* until(() => log.length === 3);
          expect(log).toEqual(["open old", "open new", "close new"]);
          expect(registry.find(FILM)).toBe(before);
          expect(yield* carryOut(before)).toEqual({ ok: true, value: "old" });
        }),
      ),
    ));

  it("counts, and not the code from before, whose layer could not be built and is not tried any more", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          let tries = 0;
          const failing = Layer.effect(Library, Effect.suspend(() => ((tries += 1), new Refused({ code: 1 }))));
          const registry = yield* workflowRegistry([filmWith(failing)], { again });
          yield* registry.renew([filmWith(Layer.succeed(Library, { name: "mended" }))], Effect.void);
          expect(registry.unready()).toEqual({});
          const triedBy = tries;
          yield* Effect.sleep("40 millis");
          expect(tries).toBeLessThanOrEqual(triedBy + 1);
          expect(yield* carryOut(registry.find(FILM))).toEqual({ ok: true, value: "mended" });
        }),
      ),
    ));
});

describe("a workflow whose layer cannot be built", () => {
  // @spec INV-WF-159
  it("is not offered and says why, holds up no other, and is offered once it can be", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          let isUp = false;
          const clip = defineFactory({ workflow: Clip, layer: Clip.toLayer(() => Effect.succeed("clip")) }).workflow;
          const Slow = make("slow");
          const slow = defineFactory({ workflow: Slow, layer: Layer.provide(Slow.toLayer(nameOfLibrary), Layer.effect(Library, Effect.as(Deferred.await(ready), { name: "slow" }))) }).workflow;
          const film = filmWith(Layer.effect(Library, Effect.suspend(() => (isUp ? Effect.succeed({ name: "up" }) : Effect.fail(new Refused({ code: 503 }))))));
          const registry = yield* workflowRegistry([slow, film, clip], { patience: "30 millis", again });
          expect(registry.keys()).toEqual(["clip@1"]);
          expect(registry.unready()).toEqual({ "slow@1": "Its layer is still being built", "film@1": "The layer of film@1 could not be built: Refused" });
          expect(registry.find(FILM)).toBeUndefined();

          isUp = true;
          yield* Deferred.succeed(ready, undefined);
          yield* until(() => registry.keys().length === 3);
          expect(registry.unready()).toEqual({});
          expect(yield* carryOut(registry.find(FILM))).toEqual({ ok: true, value: "up" });
        }),
      ),
    ));
});
