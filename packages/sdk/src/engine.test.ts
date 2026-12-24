import { Deferred, Effect, Exit, Fiber, Logger, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { type AttemptEnd, runWorkflow, workflowRegistry } from "./engine";
import { type AnyWorkflow, ArtifactSchema, humanReview, JournalError, publishFile, type RunJournal, sleep, step, StepContext, StepError, type StepHost, waitForSignal, workflow } from "./index";
import { MAX_ENTRY_VALUE_CHARS } from "./protocol";
import { memoryRun, type MemoryRun, testHost } from "./testing";

const run = Effect.runPromise;
const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));
const options = { version: 1, input: Schema.Null };
const approved = { ok: true, value: { by: "ann", automatic: false } } as const;

/** Records what steps did, so a test can tell what ran, ended, or was stopped. */
const makeLog = () => {
  const lines: Array<string> = [];
  const work = (name: string, ms = 1) =>
    step(
      name,
      Effect.gen(function* () {
        lines.push(`start ${name}`);
        yield* Effect.sleep(ms);
        lines.push(`end ${name}`);
        return name;
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => lines.push(`stop ${name}`)))),
    );
  return { lines, work };
};

const failing = (name: string, retryable = false, ms = 1) =>
  step(name, Effect.andThen(Effect.sleep(ms), new StepError({ signature: "broke", message: `${name} broke`, retryable })));

const makeRun = (flow: AnyWorkflow, more: { readonly maxAttempts?: number } = {}) => memoryRun({ workflow: flow, input: null, ...more });
const attemptOf = (flow: AnyWorkflow, memory: MemoryRun, host: StepHost = testHost()) => runWorkflow(flow, { journal: memory.claim(), host });
const finished = (memory: MemoryRun) => memory.entries().flatMap((entry) => (entry.outcome ? [entry.name] : []));

/** Notes every call that changes the run, in the order they were made. */
const counting = (journal: RunJournal, calls: Array<string>): RunJournal => ({
  ...journal,
  startStep: (entry) => Effect.andThen(Effect.sync(() => calls.push(`start ${entry.name}`)), journal.startStep(entry)),
  finishStep: (entry) => Effect.andThen(Effect.sync(() => calls.push(`finish ${entry.name}`)), journal.finishStep(entry)),
  leave: (because) => Effect.andThen(Effect.sync(() => calls.push("leave")), journal.leave(because)),
  finish: (result) => Effect.andThen(Effect.sync(() => calls.push("finish run")), journal.finish(result)),
});

describe("branches that cannot go on", () => {
  // @spec INV-WF-011
  it("lets a sibling go through all its steps before leaving the run to wait", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        const flow = workflow("w", options, () =>
          Effect.all(
            [
              humanReview("approve"),
              Effect.gen(function* () {
                yield* work("a");
                // Work between steps is seen too, even slow work.
                yield* Effect.sleep(30);
                yield* Effect.forEach([1, 2, 3], (n) => work(`b-${n}`, n * 3), { concurrency: "unbounded" });
                return yield* work("c");
              }),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.map(([review]) => review.by)),
        );
        const memory = makeRun(flow);
        expect(yield* attemptOf(flow, memory)).toEqual({ end: "released", reason: "waiting", status: "waiting" });
        expect(finished(memory)).toEqual(["a", "b-1", "b-2", "b-3", "c"]);
        memory.answer("approve", approved);
        expect(yield* attemptOf(flow, memory)).toEqual({ end: "finished", status: "completed" });
        expect(lines.filter((line) => line.startsWith("start"))).toHaveLength(5);
      }),
    ));

  // @spec INV-WF-011
  it("saves steps under way before leaving to retry, and does not run them again", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        const flow = workflow("w", options, () =>
          Effect.all([failing("flaky", true), work("paid", 40), humanReview("approve")], { concurrency: "unbounded" }).pipe(Effect.as(true)),
        );
        const memory = makeRun(flow, { maxAttempts: 2 });
        const calls: Array<string> = [];
        expect(yield* runWorkflow(flow, { journal: counting(memory.claim(), calls), host: testHost() })).toEqual({ end: "released", reason: "retry", status: "queued" });
        // It leaves once, after the last report.
        expect(calls).toEqual(["start flaky", "start paid", "finish flaky", "finish paid", "leave"]);
        expect(finished(memory)).toEqual(["paid"]);
        // No attempts are left the second time, so the failure is kept and fails the workflow.
        expect(yield* attemptOf(flow, memory)).toEqual({ end: "finished", status: "failed" });
        expect(memory.outcome()).toEqual({ ok: false, error: { signature: "broke", message: "flaky broke", step: "flaky" } });
        expect(lines).toEqual(["start paid", "end paid"]);
      }),
    ));

  // @spec INV-WF-011
  it("says what a stopped step had cost before it leaves, and nothing of one that cost nothing", () =>
    run(
      Effect.gen(function* () {
        const lost = (name: string, millicents: number) =>
          step(name, StepContext.use(({ addCost }) => Effect.andThen(addCost({ millicents }), Effect.as(Effect.sleep(10_000), name))));
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            yield* Effect.all(
              [
                humanReview("approve"),
                Effect.raceFirst(lost("paid", 7), step("fast", Effect.delay(Effect.succeed("fast"), 20))),
                Effect.raceFirst(lost("free", 0), step("quick", Effect.delay(Effect.succeed("quick"), 20))),
              ],
              { concurrency: "unbounded" },
            );
            return 1;
          }),
        );
        const memory = makeRun(flow);
        const calls: Array<string> = [];
        const journal = memory.claim();
        const listened: RunJournal = {
          ...counting(journal, calls),
          stopStep: (stopped) => Effect.andThen(Effect.sync(() => calls.push(`stop ${stopped.name} ${stopped.costMillicents}`)), journal.stopStep(stopped)),
        };
        yield* runWorkflow(flow, { journal: listened, host: testHost() });
        expect(calls.filter((call) => call.startsWith("stop"))).toEqual(["stop paid 7"]);
        expect(calls.filter((call) => call === "leave")).toHaveLength(1);
        expect(calls.at(-1)).toBe("leave");
      }),
    ));

  // Later nobody can tell: a worker that is killed says nothing more, and a stopped step leaves no result.
  // @spec INV-WF-011
  it("says what each step needs when it starts, and how long one that had a place on the machine had run when it was stopped", () =>
    run(
      Effect.gen(function* () {
        const stopped = (name: string, needs: ReadonlyArray<string>) => step(name, { needs }, Effect.as(Effect.sleep(10_000), name));
        const flow = workflow("w", options, () =>
          Effect.as(Effect.raceAllFirst([stopped("render", ["film"]), stopped("idle", []), step("quick", Effect.delay(Effect.succeed("quick"), 20))]), 1),
        );
        const journal = makeRun(flow).claim();
        const started: Array<Parameters<RunJournal["startStep"]>[0]> = [];
        const told: Array<Parameters<RunJournal["stopStep"]>[0]> = [];
        const listened: RunJournal = {
          ...journal,
          startStep: (entry) => Effect.andThen(Effect.sync(() => started.push(entry)), journal.startStep(entry)),
          stopStep: (entry) => Effect.andThen(Effect.sync(() => told.push(entry)), journal.stopStep(entry)),
        };
        yield* runWorkflow(flow, { journal: listened, host: testHost() });
        expect(started.map(({ name, needs }) => [name, needs])).toEqual([["render", ["film"]], ["idle", []], ["quick", []]]);
        expect(told).toMatchObject([{ name: "render", costMillicents: 0 }]);
        expect(told[0]?.durationMs).toBeGreaterThan(0);
        expect(told[0]?.durationMs).toBeLessThan(10_000);
      }),
    ));

  // @spec INV-WF-012
  it("leaves for a retry first, then for another worker, then to wait", () =>
    run(
      Effect.gen(function* () {
        const left: Array<string> = [];
        const watched = (journal: RunJournal): RunJournal => ({
          ...journal,
          leave: (because) => {
            left.push(JSON.stringify(because));
            return journal.leave(because);
          },
        });
        const host = testHost({ takeRoom: (needs) => Effect.succeed(needs.includes("gpu") ? "elsewhere" : "taken") });
        const render = step("render", { needs: ["gpu"] }, Effect.succeed("clip"));
        const branches = [humanReview("approve"), sleep("nap", "1 hour"), render, failing("flaky", true)];
        for (const count of [2, 3, 4]) {
          const flow = workflow("w", options, () => Effect.as(Effect.all(branches.slice(0, count), { concurrency: "unbounded" }), 1));
          yield* runWorkflow(flow, { journal: watched(makeRun(flow).claim()), host });
        }
        expect(left.map((line) => parseJson(line))).toEqual([
          { reason: "waiting", names: ["approve", "nap"] },
          { reason: "elsewhere", step: "render", needs: ["gpu"], waits: ["approve", "nap"] },
          { reason: "retry", step: "flaky", error: { signature: "broke", message: "flaky broke", retryable: true } },
        ]);
      }),
    ));

  it("tells the machine what each step was given room for", () =>
    run(
      Effect.gen(function* () {
        const told: Array<string> = [];
        const host = testHost();
        const tools: StepHost["tools"] = (given) => {
          told.push(`${given.name}: ${given.needs.join()}`);
          return host.tools(given);
        };
        const flow = workflow("w", options, () =>
          Effect.andThen(step("render", { needs: ["gpu", "editor"] }, Effect.succeed("clip")), step("title", Effect.succeed("Tides"))),
        );
        yield* attemptOf(flow, makeRun(flow), { ...host, tools });
        expect(told).toEqual(["render: gpu,editor", "title: "]);
      }),
    ));

  it("asks for room without waiting only when nothing else of the run is under way", () =>
    run(
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const allAsked = yield* Deferred.make<void>();
        let free = 1;
        const host = testHost({
          takeRoom: (needs, { wait }) =>
            Effect.gen(function* () {
              asked.push(`${needs.join()} ${wait}`);
              if (asked.length === 3) yield* Deferred.succeed(allAsked, undefined);
              yield* Effect.yieldNow;
              while (free === 0) {
                if (!wait) return "elsewhere" as const;
                yield* Effect.sleep(1);
              }
              free -= 1;
              yield* Effect.addFinalizer(() => Effect.sync(() => void (free += 1)));
              return "taken" as const;
            }),
        });
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            yield* Effect.forEach(["a", "b", "c"], (name) => step(name, { needs: [name] }, Effect.as(Deferred.await(allAsked), "done")), { concurrency: "unbounded" });
            return yield* step("d", { needs: ["d"] }, Effect.succeed("done"));
          }),
        );
        expect(yield* attemptOf(flow, makeRun(flow), host)).toMatchObject({ end: "finished" });
        expect(asked).toEqual(["a false", "b true", "c true", "d false"]);
        free = 0;
        expect(yield* attemptOf(flow, makeRun(flow), host)).toMatchObject({ end: "released", reason: "elsewhere" });
      }),
    ));

  it("keeps the run while a sibling waits for room, though no step has any", () =>
    run(
      Effect.gen(function* () {
        const siblingWaits = yield* Deferred.make<void>();
        const roomAgain = yield* Deferred.make<void>();
        const asked: Array<string> = [];
        const host = testHost({
          takeRoom: (needs, { wait }) =>
            Effect.gen(function* () {
              asked.push(`${needs.join()} ${wait}`);
              if (needs.includes("first")) return "taken";
              // Another run took the room that "first" gave back, until "second" has asked for it too.
              yield* Deferred.succeed(needs.includes("sibling") ? siblingWaits : roomAgain, undefined);
              if (!wait) return "elsewhere";
              yield* Deferred.await(roomAgain);
              return "taken";
            }),
        });
        const flow = workflow("w", options, () =>
          Effect.as(
            Effect.all(
              [
                Effect.andThen(
                  step("first", { needs: ["first"] }, Effect.as(Deferred.await(siblingWaits), "done")),
                  step("second", { needs: ["second"] }, Effect.succeed("done")),
                ),
                step("sibling", { needs: ["sibling"] }, Effect.succeed("done")),
              ],
              { concurrency: "unbounded" },
            ),
            1,
          ),
        );
        expect(yield* attemptOf(flow, makeRun(flow), host)).toMatchObject({ end: "finished" });
        expect(asked).toEqual(["first false", "sibling true", "second true"]);
      }),
    ));
});

describe("the room a step takes", () => {
  // @spec INV-WF-030
  it.each(["saved", "lost"])("is held until its result is %s", (end) =>
    run(
      Effect.gen(function* () {
        const seen: Array<string> = [];
        const host = testHost({ takeRoom: () => Effect.as(Effect.addFinalizer(() => Effect.sync(() => seen.push("room is free"))), "taken") });
        const flow = workflow("w", options, () => step("render", { needs: ["gpu"] }, Effect.sync(() => (seen.push("rendered"), "clip"))));
        const journal = makeRun(flow).claim();
        const slow: RunJournal = {
          ...journal,
          finishStep: (done) =>
            Effect.gen(function* () {
              yield* Effect.sleep(20);
              seen.push(end);
              return yield* end === "saved" ? journal.finishStep(done) : new JournalError({ reason: "unavailable", message: "It does not answer" });
            }),
        };
        yield* Effect.exit(runWorkflow(flow, { journal: slow, host }));
        expect(seen).toEqual(["rendered", end, "room is free"]);
      }),
    ));
});

describe("a race between waits", () => {
  const { work } = makeLog();
  const flow = workflow("w", options, () =>
    Effect.gen(function* () {
      const review = humanReview("approve").pipe(Effect.as("approved"));
      const first = yield* Effect.raceFirst(review, sleep("too-late", "1 hour").pipe(Effect.as("timeout")));
      yield* work(first);
      yield* waitForSignal("go", Schema.Null);
      return first;
    }),
  );

  it("waits for both, and is a timeout when the time is up first", () =>
    run(
      Effect.gen(function* () {
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        expect(memory.waitingFor()).toEqual(["approve", "too-late"]);
        memory.passTime("1 hour");
        yield* attemptOf(flow, memory);
        expect(memory.waitingFor()).toEqual(["go"]);
        // Approved too late: a replay still takes the path that was taken.
        memory.answer("approve", approved);
        memory.answer("go", { ok: true, value: null });
        yield* attemptOf(flow, memory);
        expect(memory.outcome()).toEqual({ ok: true, value: "timeout" });
        expect(finished(memory)).not.toContain("approved");
      }),
    ));

  it("is an approval when that comes first", () =>
    run(
      Effect.gen(function* () {
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        memory.answer("approve", approved);
        memory.passTime("1 hour");
        memory.answer("go", { ok: true, value: null });
        yield* attemptOf(flow, memory);
        expect(memory.outcome()).toEqual({ ok: true, value: "approved" });
      }),
    ));

  // @spec INV-WF-011
  it("does not start the loser again when a resumed run first tries an earlier step again", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            yield* Effect.ignore(failing("caught"));
            yield* Effect.raceFirst(work("loser", 1000), work("winner"));
            return yield* failing("last");
          }),
        );
        const memory = makeRun(flow);
        expect(yield* attemptOf(flow, memory)).toEqual({ end: "finished", status: "failed" });
        memory.rerun();
        lines.length = 0;
        expect(yield* attemptOf(flow, memory)).toEqual({ end: "finished", status: "failed" });
        expect(lines).toEqual([]);
      }),
    ));

  it("can race a step, whose finish frees the run from the wait", () =>
    run(
      Effect.gen(function* () {
        const raced = workflow("w", options, () => Effect.raceFirst(humanReview("approve").pipe(Effect.as("approved")), work("quick", 5)));
        const memory = makeRun(raced);
        expect(yield* attemptOf(raced, memory)).toEqual({ end: "finished", status: "completed" });
        expect(memory.outcome()).toEqual({ ok: true, value: "quick" });
      }),
    ));
});

describe("failures", () => {
  // @spec INV-WF-002, INV-WF-009
  it("stops the siblings of a step that failed for good, and keeps no outcome for them", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            const caught = yield* Effect.all([work("slow", 10_000), failing("bad", false, 300), work("quick")], { concurrency: "unbounded" }).pipe(
              Effect.as("all fine"),
              Effect.catchTag("StepFailed", (failed) => Effect.succeed(`${failed.step}: ${failed.signature}`)),
            );
            yield* humanReview("approve");
            return caught;
          }),
        );
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        expect(lines).toEqual(["start slow", "start quick", "end quick", "stop slow"]);
        expect(finished(memory)).toEqual(["bad", "quick"]);
        expect(memory.entries().map((entry) => entry.name)).toEqual(["slow", "bad", "quick", "approve"]);
        memory.answer("approve", approved);
        yield* attemptOf(flow, memory);
        expect(memory.outcome()).toEqual({ ok: true, value: "bad: broke" });
        // The replay did not start the step that was stopped.
        expect(lines).toHaveLength(4);
      }),
    ));

  it("saves a sibling whose work was done when the failure came", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () =>
          Effect.all([step("done", Effect.succeed("paid")), failing("bad", false, 5)], { concurrency: "unbounded" }).pipe(Effect.as(1)),
        );
        const memory = makeRun(flow);
        const journal = memory.claim();
        const slowly: RunJournal = {
          ...journal,
          // The failure is saved, and stops the sibling, while the sibling's own save is on its way.
          finishStep: (entry) => (entry.name === "done" ? Effect.delay(journal.finishStep(entry), 20) : journal.finishStep(entry)),
        };
        expect(yield* runWorkflow(flow, { journal: slowly, host: testHost() })).toMatchObject({ end: "finished", status: "failed" });
        expect(finished(memory)).toEqual(["done", "bad"]);
      }),
    ));

  it("records what a failed step cost, whether it is tried again or not", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () =>
          step(
            "dear",
            Effect.gen(function* () {
              const { addCost } = yield* StepContext;
              yield* addCost({ millicents: 7, providerId: "p" });
              yield* addCost({ millicents: 1 });
              return yield* new StepError({ signature: "outage", message: "down", retryable: true });
            }),
          ),
        );
        const memory = makeRun(flow, { maxAttempts: 2 });
        yield* attemptOf(flow, memory);
        yield* attemptOf(flow, memory);
        expect(memory.entries()).toMatchObject([{ name: "dear", costMillicents: 16, outcome: { ok: false } }]);
      }),
    ));

  // @spec INV-WF-095
  it("keeps the result of a step that says a cost which is no number, counts the others, and says so", () => {
    const logged: Array<string> = [];
    return run(
      Effect.gen(function* () {
        const price = (millicents: number) => StepContext.use(({ addCost }) => addCost({ millicents, providerId: "p" }));
        const flow = workflow("w", options, () => step("paid", Effect.as(Effect.all([price(7), price(Number.NaN), price(Number.POSITIVE_INFINITY), price(1)]), "done")));
        const memory = makeRun(flow);
        expect(yield* attemptOf(flow, memory)).toEqual({ end: "finished", status: "completed" });
        expect(memory.entries()).toMatchObject([{ name: "paid", costMillicents: 8, outcome: { ok: true, value: "done" } }]);
        expect(logged).toHaveLength(2);
        expect(logged[0]).toContain('"paid"');
      }).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make(({ message }) => logged.push(String(message)))]))),
    );
  });

  // @spec INV-WF-007
  it("records what a step had cost when a sibling's failure or a lost race stopped it", () =>
    run(
      Effect.gen(function* () {
        const dear = (name: string) =>
          step(
            name,
            Effect.gen(function* () {
              const { addCost } = yield* StepContext;
              yield* addCost({ millicents: 7, providerId: "p" });
              return yield* Effect.never.pipe(Effect.onInterrupt(() => addCost({ millicents: 2 })));
            }),
          );
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            yield* Effect.raceFirst(step("quick", Effect.as(Effect.sleep(5), "quick")), dear("loser"));
            yield* Effect.all([dear("sibling"), failing("bad", false, 5), step("free", Effect.never)], { concurrency: "unbounded" });
            return 1;
          }),
        );
        const memory = makeRun(flow);
        const journal = memory.claim();
        const told: Array<Parameters<RunJournal["stopStep"]>[0]> = [];
        const listening: RunJournal = {
          ...journal,
          stopStep: (stopped) => Effect.andThen(Effect.sync(() => told.push(stopped)), journal.stopStep(stopped)),
        };
        expect(yield* runWorkflow(flow, { journal: listening, host: testHost() })).toMatchObject({ end: "finished", status: "failed" });
        // One that had cost nothing and had no place on the machine has nothing to say.
        expect(told).toMatchObject([
          { name: "loser", costMillicents: 9, providerId: "p" },
          { name: "sibling", costMillicents: 9, providerId: "p" },
        ]);
        expect(memory.entries().flatMap((entry) => (entry.costMillicents > 0 ? [[entry.name, entry.costMillicents, entry.outcome]] : []))).toEqual([
          ["loser", 9, undefined],
          ["sibling", 9, undefined],
        ]);
      }),
    ));

  // @spec INV-WF-002
  it("runs only what failed when a failed run is run again", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        let down = true;
        const flow = workflow("w", options, () =>
          Effect.andThen(
            work("paid"),
            step("upload", Effect.suspend(() => (down ? new StepError({ signature: "down", message: "down" }) : Effect.succeed("up")))),
          ),
        );
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        down = false;
        memory.rerun();
        yield* attemptOf(flow, memory);
        expect(memory.outcome()).toEqual({ ok: true, value: "up" });
        expect(lines).toEqual(["start paid", "end paid"]);
      }),
    ));

  it("goes on when a rerun takes another path and no longer asks for some of what is kept", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        let down = true;
        const flow = workflow("w", options, () =>
          Effect.gen(function* () {
            const upload = step("upload", Effect.suspend(() => (down ? new StepError({ signature: "down", message: "down" }) : Effect.succeed("up"))));
            const how = yield* upload.pipe(Effect.catchTag("StepFailed", () => work("by-hand")));
            yield* work("report");
            return yield* down ? failing("last") : Effect.succeed(how);
          }),
        );
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        down = false;
        memory.rerun();
        yield* attemptOf(flow, memory);
        expect(memory.outcome()).toEqual({ ok: true, value: "up" });
        expect(lines.filter((line) => line === "start report")).toHaveLength(1);
      }),
    ));

  const failureOf = (flow: AnyWorkflow) =>
    Effect.gen(function* () {
      const memory = makeRun(flow);
      yield* attemptOf(flow, memory);
      const outcome = memory.outcome();
      return outcome?.ok === false ? outcome.error : undefined;
    });

  // @spec INV-WF-004
  it("ends the run with a useful message for every kind of mistake", () =>
    run(
      Effect.gen(function* () {
        const broken: { readonly deep?: { readonly er: string } } = {};
        const boom = (): string => {
          const { deep } = broken;
          return (deep ?? Schema.decodeUnknownSync(Schema.Struct({ er: Schema.String }))(null)).er;
        };
        const twice = Effect.andThen(step("draft", Effect.succeed("one")), step("draft", Effect.succeed("two")));
        class NoFunds extends Schema.TaggedError<NoFunds>()("NoFunds", { message: Schema.String }) {}

        const defect = yield* failureOf(workflow("w", options, () => Effect.sync(boom)));
        expect(defect?.signature).toBe("defect");
        expect(defect?.message).toContain("Expected");
        expect(yield* failureOf(workflow("w", options, () => Effect.succeed(boom())))).toMatchObject({ signature: "defect" });
        expect(yield* failureOf(workflow("w", options, () => step("s", Effect.sync(boom))))).toMatchObject({ signature: "defect" });
        expect(yield* failureOf(workflow("w", options, () => new NoFunds({ message: "empty" })))).toEqual({ signature: "NoFunds", message: "empty" });
        expect(yield* failureOf(workflow("w", options, () => step("s", Effect.fail("plain text"))))).toEqual({ signature: "failed", message: "plain text", step: "s" });
        expect(yield* failureOf(workflow("w", options, () => twice))).toEqual({
          signature: "workflow_mistake",
          message: 'Two things in this run are named "draft". Number the ones in a loop, like "draft-1"',
        });
        expect((yield* failureOf(workflow("w", options, () => step("my draft", Effect.succeed("text")))))?.message).toContain('"my draft" cannot be a name');
        expect(yield* failureOf(workflow("w", options, () => Effect.succeed(Number.NaN)))).toMatchObject({ signature: "value_not_json" });
        expect(yield* failureOf(workflow("w", options, () => step("s", Effect.succeed("x".repeat(MAX_ENTRY_VALUE_CHARS)))))).toMatchObject({ signature: "value_too_large" });
        expect(yield* failureOf(workflow("w", options, () => Effect.succeed("x".repeat(MAX_ENTRY_VALUE_CHARS))))).toMatchObject({ signature: "value_too_large" });
        expect(yield* failureOf(workflow("w", options, () => step("s", Effect.interrupt)))).toMatchObject({ signature: "interrupted" });
        expect(yield* failureOf(workflow("w", options, () => Effect.interrupt))).toMatchObject({ signature: "interrupted" });
        const unreadable = yield* failureOf(workflow("w", { version: 1, input: Schema.String }, () => Effect.succeed(1)));
        expect(unreadable?.signature).toBe("value_unreadable");
        expect(unreadable?.message).toContain('"input"');
      }),
    ));

  // @spec INV-WF-004
  it("does not run the second of two steps with one name", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        const flow = workflow("w", options, () => Effect.andThen(work("draft"), work("draft")));
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        const outcome = memory.outcome();
        expect(outcome?.ok === false ? outcome.error.message : outcome).toContain('named "draft"');
        expect(lines).toEqual(["start draft", "end draft"]);
      }),
    ));

  // @spec INV-WF-004
  it("does not take one answer for two waits with one name", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () => Effect.as(Effect.andThen(humanReview("approve"), humanReview("approve")), 1));
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        memory.answer("approve", approved);
        yield* attemptOf(flow, memory);
        const outcome = memory.outcome();
        expect(outcome?.ok === false ? outcome.error.message : outcome).toContain('named "approve"');
      }),
    ));

  it("keeps the failure of a value that does not fit, so it can be caught, with what it cost", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () =>
          step("s", { success: Schema.Int }, Effect.andThen(StepContext.use(({ addCost }) => addCost({ millicents: 3 })), Effect.succeed(1.5))).pipe(
            Effect.catchTag("StepFailed", (failed) => Effect.succeed(failed.signature)),
          ),
        );
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        expect(memory.outcome()).toEqual({ ok: true, value: "value_not_json" });
        expect(memory.entries()).toMatchObject([{ costMillicents: 3 }]);
      }),
    ));
});

describe("losing the run", () => {
  // @spec INV-WF-006
  it("ends everything at once when the lease is lost", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        const calls: Array<string> = [];
        const flow = workflow("w", options, () => Effect.as(Effect.all([work("long", 5000), work("short", 60)], { concurrency: "unbounded" }), 1));
        const memory = makeRun(flow);
        const running = yield* Effect.forkChild(runWorkflow(flow, { journal: counting(memory.claim(), calls), host: testHost() }));
        while (!lines.includes("start short")) yield* Effect.sleep(1);
        memory.claim();
        const exit = yield* Fiber.await(running);
        expect(exit).toMatchObject(Exit.fail(new JournalError({ reason: "lease_lost", message: "Attempt 1 no longer holds the run" })));
        expect(lines).toEqual(["start long", "start short", "end short", "stop long"]);
        expect(calls).toEqual(["start long", "start short", "finish short"]);
      }),
    ));

  it("stops its steps and writes nothing more when it is interrupted, even in the middle of a save", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        const calls: Array<string> = [];
        const flow = workflow("w", options, () => Effect.as(Effect.all([work("long", 5000), work("short", 1)], { concurrency: "unbounded" }), 1));
        const memory = makeRun(flow);
        const journal = memory.claim();
        const saving = yield* Deferred.make<void>();
        const stuck: RunJournal = { ...journal, finishStep: () => Effect.andThen(Deferred.succeed(saving, undefined), Effect.never) };
        const running = yield* Effect.forkChild(runWorkflow(flow, { journal: counting(stuck, calls), host: testHost() }));
        yield* Deferred.await(saving);
        yield* Fiber.interrupt(running);
        expect(lines).toEqual(["start long", "start short", "end short", "stop long"]);
        yield* Effect.sleep(10);
        expect(calls).toEqual(["start long", "start short", "finish short"]);
        expect(memory.status()).toBe("running");
      }),
    ));

  // @spec INV-WF-029
  it("stops when the run is cancelled", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        const calls: Array<string> = [];
        const flow = workflow("w", options, () =>
          Effect.as(Effect.all([work("long", 5000), Effect.andThen(work("short", 60), work("next"))], { concurrency: "unbounded" }), 1),
        );
        const memory = makeRun(flow);
        const running = yield* Effect.forkChild(runWorkflow(flow, { journal: counting(memory.claim(), calls), host: testHost() }));
        while (!lines.includes("start short")) yield* Effect.sleep(1);
        memory.requestCancel();
        const end: AttemptEnd = yield* Fiber.join(running);
        expect(end).toEqual({ end: "cancelled" });
        expect(lines).toEqual(["start long", "start short", "end short", "stop long"]);
        expect(calls).toEqual(["start long", "start short", "finish short", "start next"]);
      }),
    ));

  // @spec INV-WF-029
  it("stops at a wait too when the run is cancelled, and does not leave the run to wait", () =>
    run(
      Effect.gen(function* () {
        const calls: Array<string> = [];
        const flow = workflow("w", options, () => Effect.andThen(step("quick", Effect.sync(() => (memory.requestCancel(), "done"))), waitForSignal("go", Schema.Null)));
        const memory = makeRun(flow);
        expect(yield* runWorkflow(flow, { journal: counting(memory.claim(), calls), host: testHost() })).toEqual({ end: "cancelled" });
        expect(calls).toEqual(["start quick", "finish quick"]);
        expect(memory.entries().map(({ name }) => name)).toEqual(["quick"]);
      }),
    ));

  it("lets steps under way finish when the control plane cannot be reached, then gives up without starting more", () =>
    run(
      Effect.gen(function* () {
        const { work } = makeLog();
        const calls: Array<string> = [];
        const flow = workflow("w", options, () =>
          Effect.as(Effect.all([Effect.andThen(work("paid", 20), work("next")), Effect.andThen(Effect.sleep(5), sleep("nap", 5))], { concurrency: "unbounded" }), 1),
        );
        const memory = makeRun(flow);
        const down = new JournalError({ reason: "unavailable", message: "down" });
        const journal: RunJournal = { ...memory.claim(), askWait: () => down };
        expect(yield* Effect.flip(runWorkflow(flow, { journal: counting(journal, calls), host: testHost() }))).toEqual(down);
        expect(calls).toEqual(["start paid", "finish paid"]);
        expect(finished(memory)).toEqual(["paid"]);
      }),
    ));
});

describe("a step that is repeated", () => {
  // @spec INV-WF-003
  it("has the idempotency key it had before", () =>
    run(
      Effect.gen(function* () {
        const keys: Array<string> = [];
        const flow = workflow("w", options, () =>
          step(
            "pay",
            StepContext.use(({ attempt, idempotencyKey }) => {
              keys.push(`${attempt} ${idempotencyKey}`);
              return attempt === 1 ? Effect.never : Effect.succeed("paid");
            }),
          ),
        );
        const memory = makeRun(flow);
        const crashed = yield* Effect.forkChild(attemptOf(flow, memory));
        while (keys.length === 0) yield* Effect.sleep(1);
        yield* Fiber.interrupt(crashed);
        expect(yield* attemptOf(flow, memory)).toEqual({ end: "finished", status: "completed" });
        expect(keys).toEqual(["1 run-1/pay", "2 run-1/pay"]);
      }),
    ));

  // @spec INV-WF-003, INV-WF-021
  it("has that key after the run was sent back past it too, and only the step it was sent back to hears why, also after a crash", () =>
    run(
      Effect.gen(function* () {
        const calls: Array<string> = [];
        let crash = false;
        const calling = (name: string) =>
          step(
            name,
            StepContext.use(({ idempotencyKey, feedback }) => {
              calls.push(`${idempotencyKey}: ${JSON.stringify(feedback)}`);
              return crash ? Effect.never : Effect.succeed(name);
            }),
          );
        const flow = workflow("w", options, () => Effect.andThen(calling("order"), Effect.andThen(calling("pay"), Effect.as(humanReview("approve"), 1))));
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        expect(calls.splice(0)).toEqual(["run-1/order: undefined", "run-1/pay: undefined"]);

        memory.rewind("order", "Make it blue");
        crash = true;
        const crashed = yield* Effect.forkChild(attemptOf(flow, memory));
        while (calls.length === 0) yield* Effect.sleep(1);
        yield* Fiber.interrupt(crashed);
        crash = false;
        yield* attemptOf(flow, memory);
        const again = 'run-1/order: {"step":"order","note":"Make it blue","previous":"order"}';
        expect(calls).toEqual([again, again, "run-1/pay: undefined"]);
      }),
    ));
});

describe("starting a step", () => {
  it("takes the outcome the control plane already has, and does no work", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        const flow = workflow("w", options, () => work("paid"));
        const memory = makeRun(flow);
        const journal: RunJournal = { ...memory.claim(), startStep: () => Effect.succeed({ next: "finished", outcome: { ok: true, value: "saved" } }) };
        yield* runWorkflow(flow, { journal, host: testHost() });
        expect(memory.outcome()).toEqual({ ok: true, value: "saved" });
        expect(lines).toEqual([]);
      }),
    ));

  // @spec INV-WF-021
  it.each(["as each step starts", "only when the run is opened, as an older control plane does"])("tells the reviewer's note to the step the run was sent back to, and to no other: %s", (when) =>
    run(
      Effect.gen(function* () {
        const heard: Array<string> = [];
        const hears = (name: string) => step(name, StepContext.use(({ feedback }) => Effect.sync(() => (heard.push(`${name}: ${feedback?.note}`), name))));
        const flow = workflow("w", options, () => Effect.andThen(hears("draft"), Effect.andThen(hears("title"), Effect.as(humanReview("approve"), 1))));
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        memory.rewind("draft", "Shorter");
        const journal = memory.claim();
        const older: RunJournal = {
          ...journal,
          startStep: (entry) => Effect.map(journal.startStep(entry), (reply) => (reply.next === "run" ? { ...reply, feedback: undefined } : reply)),
        };
        const newer = { ...journal, open: Effect.map(journal.open, (open) => ({ ...open, feedback: undefined })) };
        yield* runWorkflow(flow, { journal: when === "as each step starts" ? newer : older, host: testHost() });
        expect(heard).toEqual(["draft: undefined", "title: undefined", "draft: Shorter", "title: undefined"]);
      }),
    ));

  it("does not keep the run for a sibling that was refused room as well", () =>
    run(
      Effect.gen(function* () {
        const asked: Array<string> = [];
        const host = testHost({ takeRoom: (needs, { wait }) => Effect.sync(() => (asked.push(`${needs.join()} ${wait}`), "elsewhere" as const)) });
        const flow = workflow("w", options, () =>
          Effect.as(Effect.forEach(["a", "b"], (name) => step(name, { needs: [name] }, Effect.succeed(name)), { concurrency: "unbounded" }), 1),
        );
        expect(yield* attemptOf(flow, makeRun(flow), host)).toMatchObject({ reason: "elsewhere" });
        expect(asked).toEqual(["a false", "b false"]);
      }),
    ));

  it("does not start again what a failure had stopped, though the code before that failure is slow", () =>
    run(
      Effect.gen(function* () {
        const { lines, work } = makeLog();
        const flow = workflow("w", options, () =>
          Effect.all([Effect.andThen(Effect.sleep(15), failing("bad")), work("sibling", 5000)], { concurrency: "unbounded" }).pipe(
            Effect.catchTag("StepFailed", () => humanReview("approve")),
            Effect.as("ended"),
          ),
        );
        const memory = makeRun(flow);
        yield* attemptOf(flow, memory);
        memory.answer("approve", approved);
        yield* attemptOf(flow, memory);
        expect(memory.outcome()).toEqual({ ok: true, value: "ended" });
        expect(lines).toEqual(["start sibling", "stop sibling"]);
      }),
    ));
});

describe("the ends of a run", () => {
  it("hands on the file a workflow answers with", () =>
    run(
      Effect.gen(function* () {
        const flow = workflow("w", options, () => step("film", { success: ArtifactSchema }, publishFile("film.mp4")));
        const journal = makeRun(flow).claim();
        const results: Array<string | undefined> = [];
        const watched: RunJournal = {
          ...journal,
          finishStep: (entry) => Effect.andThen(Effect.sync(() => results.push(entry.artifact?.uri)), journal.finishStep(entry)),
          finish: (result) => Effect.andThen(Effect.sync(() => results.push(result.artifact?.uri)), journal.finish(result)),
        };
        yield* runWorkflow(flow, { journal: watched, host: testHost() });
        expect(results).toEqual(["memory://film.mp4", "memory://film.mp4"]);
      }),
    ));

  it("refuses a run that is for another version, and leaves it alone", () =>
    run(
      Effect.gen(function* () {
        const old = workflow("w", { ...options, version: 1 }, () => Effect.succeed(1));
        const next = workflow("w", { ...options, version: 2 }, () => Effect.succeed(1));
        const memory = makeRun(old);
        expect(yield* Effect.flip(attemptOf(next, memory))).toMatchObject({ reason: "refused", message: "The run is for w@1, not w@2" });
        expect(memory.status()).toBe("running");
      }),
    ));

  // @spec INV-WF-025
  it("finds workflows by name and version, and refuses two that are the same", () =>
    run(
      Effect.gen(function* () {
        const one = workflow("w", { ...options, version: 1 }, () => Effect.succeed(1));
        const two = workflow("w", { ...options, version: 2 }, () => Effect.succeed(2));
        const registry = yield* workflowRegistry([one, two, one]);
        expect(registry.keys).toEqual(["w@1", "w@2"]);
        expect(registry.find({ name: "w", version: 2 })).toBe(two);
        expect(registry.find({ name: "w", version: 3 })).toBeUndefined();
        const copy = workflow("w", { ...options, version: 2 }, () => Effect.succeed(3));
        expect(yield* Effect.flip(workflowRegistry([two, copy]))).toMatchObject({ message: "Two workflows are w@2. Rename one, or raise its version" });
        // Changed code takes the place of what was there, or nothing does.
        expect(yield* Effect.flip(registry.renew([two, copy]))).toMatchObject({ message: "Two workflows are w@2. Rename one, or raise its version" });
        expect(registry.find({ name: "w", version: 2 })).toBe(two);
        yield* registry.renew([copy]);
        expect([1, 2].map((version) => registry.find({ name: "w", version }))).toEqual([one, copy]);
      }),
    ));
});
