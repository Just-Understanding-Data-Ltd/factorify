/**
 * Test a workflow without a server, a worker or an agent:
 *
 * ```ts
 * const test = yield* testWorkflow(article, { input: { title: "Tides" }, agent: ({ prompt }) => `Answer to: ${prompt}` });
 * expect(test.state()).toEqual({ status: "waiting", waitingFor: ["approve"] });
 * expect(yield* test.approve("approve")).toEqual({ status: "finished", value: "..." });
 * ```
 *
 * The run is kept in memory by the rules of the real one, and replayed from the top each time it goes on.
 */
import type { MediaKind, MediaRequest } from "@tx-agent-kit/media-core";
import { type Duration, Effect, type Schema } from "effect";
import { runWorkflow } from "./engine";
import { type AgentAsk, type CommandRun, StepError, type StepHost, type StepTools } from "./journal";
import { type MemoryEntry, memoryRun, type MemoryRunOptions } from "./memory-run";
import type { Artifact, EntryError, EntryOutcome } from "./protocol";
import type { Workflow } from "./workflow";

export { type MemoryEntry, type MemoryRun, memoryRun, type MemoryRunOptions, type MemoryRunStatus } from "./memory-run";

type Answer<A> = A | Effect.Effect<A, StepError>;

export interface TestMedia {
  /** Its path in the run's folder; one is made up by default. */
  readonly path?: string;
  readonly requestId?: string;
  readonly costMillicents?: number;
}

const EXTENSION: Readonly<Record<MediaKind, string>> = { image: "png", video: "mp4", audio: "mp3" };

export interface TestHostOptions {
  /** Answers for the agent. `step` is the name of the step that asks. */
  readonly agent?: (ask: AgentAsk, step: string) => Answer<string>;
  /** What a command prints. */
  readonly command?: (run: CommandRun, step: string) => Answer<string>;
  /** What a model makes for `generate`. A model given as a value has checked the request already. */
  readonly media?: (request: MediaRequest, step: string) => Answer<TestMedia>;
  /** The file published from a path; one is made up by default. */
  readonly file?: (path: string, step: string) => Answer<Artifact>;
  /** What each agent call, command or generated file costs. */
  readonly costMillicents?: number;
  /** Whether there is room for a step. There always is by default. */
  readonly takeRoom?: StepHost["takeRoom"];
}

const answered = <A>(answer: Answer<A>): Effect.Effect<A, StepError> => (Effect.isEffect(answer) ? answer : Effect.succeed(answer));

const madeUpFile = (path: string): Artifact => ({
  uri: `memory://${path}`,
  sha256: "0".repeat(64),
  mimeType: "application/octet-stream",
  bytes: 0,
});

/** A machine that answers from the test. */
export const testHost = (options: TestHostOptions = {}): StepHost => ({
  takeRoom: options.takeRoom ?? (() => Effect.succeed("taken")),
  tools: ({ name, report }) => {
    const missing = (what: string) =>
      new StepError({ signature: "not_in_test", message: `Step "${name}" used ${what}, which this test does not provide` });
    const pay = (millicents = options.costMillicents) => (millicents === undefined ? Effect.void : report.addCost({ millicents, providerId: "test" }));
    const paid = Effect.suspend(() => pay());
    const tools: StepTools = {
      folder: "/test-run",
      askAgent: (ask) => (options.agent ? Effect.andThen(paid, Effect.suspend(() => answered(options.agent?.(ask, name) ?? ""))) : missing("an agent")),
      runCommand: (run) =>
        options.command ? Effect.andThen(paid, Effect.suspend(() => answered(options.command?.(run, name) ?? ""))) : missing("a command"),
      generateMedia: (request) => {
        const { media } = options;
        if (!media) return missing("a media model");
        return Effect.gen(function* () {
          const { path = `${name}.${EXTENSION[request.kind]}`, requestId, costMillicents } = yield* answered(media(request, name));
          yield* pay(costMillicents);
          return { path, model: request.model, ...(requestId === undefined ? {} : { requestId }), costMillicents: costMillicents ?? options.costMillicents ?? 0 };
        });
      },
      publishFile: (path) => Effect.suspend(() => answered(options.file ? options.file(path, name) : madeUpFile(path))),
    };
    return Effect.succeed(tools);
  },
});

export type TestState<O> =
  | { readonly status: "finished"; readonly value: O }
  | { readonly status: "failed"; readonly error: EntryError }
  | { readonly status: "waiting"; readonly waitingFor: ReadonlyArray<string> };

export interface TestOptions<I> extends TestHostOptions, Omit<MemoryRunOptions, "workflow" | "input"> {
  readonly input: I;
}

/** A run under test. Each action carries the run on, to its end or to where it waits again. */
export interface WorkflowTest<O> {
  readonly state: () => TestState<O>;
  /** Everything with a name that happened, in the order it started. */
  readonly entries: () => ReadonlyArray<Readonly<MemoryEntry>>;
  readonly approve: (review: string, options?: { readonly by?: string; readonly note?: string }) => Effect.Effect<TestState<O>>;
  /** Send the run back to a step, which is given the note and what it made before. */
  readonly sendBack: (to: string, note: string) => Effect.Effect<TestState<O>>;
  /** Send a signal, even before the workflow waits for it. */
  readonly signal: (name: string, value: Schema.Json) => Effect.Effect<TestState<O>>;
  /** End a child run with what it produced. */
  readonly finishChild: (name: string, value: Schema.Json) => Effect.Effect<TestState<O>>;
  readonly failChild: (name: string, error: EntryError) => Effect.Effect<TestState<O>>;
  readonly passTime: (duration: Duration.Input) => Effect.Effect<TestState<O>>;
  /** Run a failed run again from what finished. */
  readonly rerun: Effect.Effect<TestState<O>>;
}

export const testWorkflow = <I, O>(workflow: Workflow<I, O>, options: TestOptions<I>): Effect.Effect<WorkflowTest<O>> =>
  Effect.gen(function* () {
    const memory = memoryRun({ ...options, workflow, input: yield* Effect.orDie(workflow.input.encode(options.input)) });
    const host = testHost(options);

    const carryOn = Effect.gen(function* () {
      while (memory.status() === "queued") yield* Effect.orDie(runWorkflow(workflow, { journal: memory.claim(), host }));
      const outcome = memory.outcome();
      if (memory.status() === "waiting" || outcome === undefined) return { status: "waiting", waitingFor: memory.waitingFor() } as const;
      if (!outcome.ok) return { status: "failed", error: outcome.error } as const;
      return { status: "finished", value: yield* Effect.orDie(workflow.output.decode(outcome.value, "output")) } as const;
    });
    let state: TestState<O> = yield* carryOn;
    const after = (change: () => void): Effect.Effect<TestState<O>> =>
      Effect.andThen(
        Effect.sync(change),
        Effect.tap(carryOn, (next) =>
          Effect.sync(() => {
            state = next;
          }),
        ),
      );

    /** Answering what the run does not wait for would pass unnoticed, so it ends the test. */
    const answer = (name: string, outcome: EntryOutcome): Effect.Effect<TestState<O>> =>
      memory.waitingFor().includes(name)
        ? after(() => memory.answer(name, outcome))
        : Effect.die(`The run does not wait for "${name}". It is ${JSON.stringify(state)}`);

    return {
      state: () => state,
      entries: memory.entries,
      approve: (review, { by = "tester", note } = {}) =>
        answer(review, { ok: true, value: { by, automatic: false, ...(note === undefined ? {} : { note }) } }),
      sendBack: (to, note) =>
        memory.entries().some((entry) => entry.name === to && entry.outcome)
          ? after(() => memory.rewind(to, note))
          : Effect.die(`The run cannot go back to "${to}", which has not finished`),
      signal: (name, value) => after(() => memory.answer(name, { ok: true, value })),
      finishChild: (name, value) => answer(name, { ok: true, value }),
      failChild: (name, error) => answer(name, { ok: false, error }),
      passTime: (duration) => after(() => memory.passTime(duration)),
      rerun: after(memory.rerun),
    };
  });
