/**
 * Test a factory without a server, a worker or an agent, and a review page without a run (`reviewProps`):
 *
 * ```ts
 * const test = yield* testFactory(editorial, { arm: "dry", input: {}, agent: { writer: "A draft", critic: { score: 90 } } });
 * expect(test.state()).toEqual({ status: "waiting", waitingFor: ["approve"] });
 * expect(yield* test.approve("approve")).toEqual({ status: "finished", value: "..." });
 * ```
 *
 * The run is kept in memory by the rules of the real one, and replayed from the top each time it goes on. What the
 * factory says and no run used, `neverUsed(editorial)` tells at the end.
 */
import type { MediaKind, MediaRequest } from "@factorify/media-core";
import { Duration, Effect, type Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { agentCapability, choiceOf } from "./settings";
import { buildSite, built, type RunServices } from "./effect-definition";
import { runWorkflow } from "./engine";
import { armNamed, type Factory } from "./factory";
import { mimeTypeOf } from "./file-types";
import { type AgentAsk, type AgentReply, type CommandRun, type FolderToStore, JournalError, type PrunedFiles, type RunJournal, StepError, type StepHost, type HostTools } from "./journal";
import { type MemoryEntry, memoryRun, type MemoryRunOptions } from "./memory-run";
import { watch } from "./never-used";
import { whatItShares } from "./plugin";
import { type Answerer, type Artifact, type ComparedResult, DEFAULT_PASS_MARK, DEFAULT_REVIEW_SETTINGS, type EntryError, type EntryKind, type EntryOutcome, type Remarks, type ReviewSettings, type ReviewSubject, type StoredFolder } from "./protocol";
import type { CompareProps } from "./review/compare";
import type { ReviewProps } from "./review/page";
import { waitForSignal } from "./wait";
import { type AnyWorkflow, callWorkflow, type Workflow, workflow as makeWorkflow } from "./workflow";

export { type MemoryEntry, type MemoryRun, memoryRun, type MemoryRunOptions, type MemoryRunStatus } from "./memory-run";
export { neverUsed } from "./never-used";

type Answer<A> = A | Effect.Effect<A, StepError>;

/** Plays an agent: what it says, or the data it answers with. `ask` tells whom the step asked, with which settings. */
export type TestAgent = (ask: AgentAsk, step: string) => Answer<Schema.Json>;
export interface TestMedia {
  /** Its path in the run's folder; one is made up by default. */
  readonly path?: string;
  readonly requestId?: string;
  readonly costMillicents?: number;
}

const EXTENSION: Readonly<Record<MediaKind, string>> = { image: "png", video: "mp4", audio: "mp3" };

export interface TestHostOptions {
  /** Plays every agent, or answers by the name of a step or else of an agent: `{ research: { facts: [] }, writer: "A draft" }`. */
  readonly agent?: TestAgent | { readonly [stepOrAgent: string]: Schema.Json | TestAgent };
  /** What a command prints. */
  readonly command?: (run: CommandRun, step: string) => Answer<string>;
  /** What a model makes for `generate`. A model given as a value has checked the request already. */
  readonly media?: (request: MediaRequest, step: string) => Answer<TestMedia>;
  /** The file published from a path; one is made up by default. */
  readonly file?: (path: string, step: string) => Answer<Artifact>;
  /** What comes of pruning intermediate published files of the run. By default none are removed. */
  readonly pruneFiles?: (keepUris: ReadonlyArray<string>, step: string) => Answer<PrunedFiles>;
  /** What comes of keeping a folder in the bucket. By default it is kept, empty, and removed when that was asked for. */
  readonly storedFolder?: (folder: FolderToStore, step: string) => Answer<StoredFolder>;
  /** What each agent call, command or generated file costs. */
  readonly costMillicents?: number;
  /** Whether there is room for a step. There always is by default. */
  readonly takeRoom?: StepHost["takeRoom"];
  /** Whether a model's provider is down to its reserve. None is by default. */
  readonly atReserve?: (who: Answerer) => boolean;
  /** Whether it is to stop there, as with `stop_at_reserve`. None is by default. */
  readonly stopsAtReserve?: (who: Answerer) => boolean;
}

const answered = <A>(answer: Answer<A>): Effect.Effect<A, StepError> => (Effect.isEffect(answer) ? answer : Effect.succeed(answer));

const madeUpFile = (path: string): Artifact => ({
  uri: `memory://${path}`,
  sha256: "0".repeat(64),
  mimeType: mimeTypeOf(path),
  bytes: 0,
});

/** Agents that remember, for each session, how far it has gone. */
const testAgents = (played: TestHostOptions["agent"]) => {
  const ends = new Map<string, number>();
  return (ask: AgentAsk, step: string): Effect.Effect<AgentReply, StepError> | undefined => {
    const player = typeof played === "function" ? played : (played?.[step] ?? played?.[ask.agent ?? ""]);
    if (player === undefined) return undefined;
    return Effect.map(
      Effect.suspend(() => answered(typeof player === "function" ? player(ask, step) : player)),
      (answer) => {
        const { thread } = ask;
        const goesOn = thread !== undefined && ends.get(thread.sessionId) === thread.turn;
        const sessionId = goesOn ? thread.sessionId : `test-session-${ends.size + 1}`;
        const turn = (thread?.turn ?? 0) + 1;
        ends.set(sessionId, turn);
        return { text: typeof answer === "string" ? answer : JSON.stringify(answer), thread: { ...choiceOf(ask), sessionId, turn } };
      },
    );
  };
};

/** The needs that stand for every agent. */
const ALL_AGENTS = ["agent", "agent-bridge"];
/** An agent called "fact-checker" is most likely the constant FactChecker. */
const inCode = (agent: string): string => agent.replaceAll(/(?:^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_, letter: string) => letter.toUpperCase());

/** A machine that answers from the test. */
export const testHost = (options: TestHostOptions = {}): StepHost => {
  const askAgent = testAgents(options.agent);
  const tools: StepHost["tools"] = ({ name, needs, report }) => {
    const missing = (what: string) =>
      new StepError({ signature: "not_in_test", message: `Step "${name}" used ${what}, which this test does not provide` });
    const pay = (millicents = options.costMillicents) => (millicents === undefined ? Effect.void : report.addCost({ millicents, providerId: "test" }));
    const paid = Effect.suspend(() => pay());
    const tools: HostTools = {
      addCost: report.addCost,
      folder: "/test-run",
      ...(options.atReserve ? { isAtReserve: (who) => Effect.sync(() => options.atReserve?.(who) === true) } : {}),
      ...(options.stopsAtReserve ? { stopsAtReserve: (who) => Effect.sync(() => options.stopsAtReserve?.(who) === true) } : {}),
      askAgent: (ask) => {
        // A worker that has the agent answers all the same, but keeps no place for it: more would be at work than its queue allows.
        // A fallback answers in the place that the step has for the one it stands in for.
        if (!ask.standsInFor && ![agentCapability(ask.instanceId), ...ALL_AGENTS].some((need) => needs.includes(need))) {
          const agent = ask.agent === undefined ? `"${agentCapability(ask.instanceId)}"` : inCode(ask.agent);
          const whom = `the agent "${ask.agent ?? ask.instanceId}"`;
          return new StepError({ signature: "needs_agent", message: `Step "${name}" asks ${whom} and does not say that it needs it. Name the agent there: .annotate(Needs, [${agent}]), or needs: [${agent}]` });
        }
        const reply = askAgent(ask, name);
        return reply ? Effect.andThen(paid, reply) : missing(ask.agent === undefined ? "an agent" : `the agent "${ask.agent}"`);
      },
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
      pruneFiles: (keepUris) => Effect.suspend(() => answered(options.pruneFiles ? options.pruneFiles(keepUris, name) : { removed: 0, freedBytes: 0 })),
      storeFolder: (folder) =>
        Effect.suspend(() =>
          answered(
            options.storedFolder
              ? options.storedFolder(folder, name)
              : { uri: `memory://folders/${folder.as}/`, manifest: `memory://folders/${folder.as}.manifest.json`, files: 0, bytes: 0, removed: folder.thenRemove === true },
          ),
        ),
    };
    return Effect.succeed(tools);
  };
  return { takeRoom: options.takeRoom ?? (() => Effect.succeed("taken")), tools };
};

export type TestState<O> =
  | { readonly status: "finished"; readonly value: O }
  | { readonly status: "failed"; readonly error: EntryError }
  | { readonly status: "waiting"; readonly waitingFor: ReadonlyArray<string> };

interface OtherServices {
  /** Its code with other services, for a workflow of Effect's: `Layer.provide(FilmLive, Layer.succeed(Library, fake))`. The factory's own `layer` by default. */
  readonly layer?: Layer.Layer<never, never, RunServices>;
}
export interface TestOptions<I> extends TestHostOptions, OtherServices, Omit<MemoryRunOptions, "workflow" | "input"> {
  readonly input: I;
}

/** A run under test. Each action carries the run on, to its end or to where it waits again. */
export interface WorkflowTest<O> {
  readonly state: () => TestState<O>;
  /** Everything with a name that happened, in the order it started. */
  readonly entries: () => ReadonlyArray<Readonly<MemoryEntry>>;
  /** What agents were asked so far: the step, the prompt, whom it went to with which settings, and the thread it carried on. */
  readonly asked: () => ReadonlyArray<AgentAsk & { readonly step: string }>;
  readonly approve: (review: string, options?: Remarks & { readonly by?: string }) => Effect.Effect<TestState<O>>;
  /** Send the run back to a step, which is given the note, the review page's tags and fields, what was attached, and what it made before. */
  readonly sendBack: (to: string, note: string, more?: Omit<Remarks, "note">) => Effect.Effect<TestState<O>>;
  /** Send a signal, even before the workflow waits for it. One that the workflow waits for and that does not fit its schema ends the test. */
  readonly signal: (name: string, value: Schema.Json) => Effect.Effect<TestState<O>>;
  /** End a child run with what it produced. */
  readonly finishChild: (name: string, value: Schema.Json) => Effect.Effect<TestState<O>>;
  readonly failChild: (name: string, error: EntryError) => Effect.Effect<TestState<O>>;
  /** Let time pass. Every timer rings when it is due, also one that the run sets meanwhile. A `TestClock` moves with it. */
  readonly passTime: (duration: Duration.Input) => Effect.Effect<TestState<O>>;
  /** Run a failed run again from what finished. */
  readonly rerun: Effect.Effect<TestState<O>>;
}

/** Moves a `TestClock`, so that the code of the run reads the time that its timers go by. A real clock goes on by itself. */
const moveClock = (ms: number) => Effect.clockWith((clock) => ("adjust" in clock ? TestClock.adjust(ms) : Effect.void));

/** Test a workflow without its factory: an earlier version of it, or settings that no arm has. `testFactory` gives a run what its factory says. */
export const testWorkflow = <I, O>(workflow: Workflow<I, O>, { layer, ...options }: TestOptions<I>): Effect.Effect<WorkflowTest<O>> =>
  Effect.gen(function* () {
    const { shown, journal: note } = watch(workflow);
    if (layer && !workflow.effect) return yield* Effect.die(`The workflow "${workflow.name}" is not made with Workflow.make, so it has no layer to change`);
    const carriedOut = (layer && workflow.effect?.withLayer(layer)) ?? workflow;
    const memory = memoryRun({ ...options, workflow, input: yield* Effect.orDie(workflow.input.encode(options.input)) });
    const asked: Array<AgentAsk & { readonly step: string }> = [];
    const machine = testHost(options);
    const host: StepHost = {
      ...machine,
      tools: (step) =>
        Effect.map(machine.tools(step), (tools) => ({
          ...tools,
          askAgent: (ask) =>
            Effect.suspend(() => {
              asked.push({ step: step.name, ...ask });
              return tools.askAgent(ask);
            }),
        })),
    };

    const carryOn = Effect.gen(function* () {
      while (memory.status() === "queued") yield* Effect.orDie(runWorkflow(carriedOut, { journal: memory.claim(), host, shown }));
      note([...memory.forgotten(), ...memory.entries()]);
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
      asked: () => asked,
      approve: (review, { by = "tester", note, tags, data, attachments } = {}) =>
        answer(review, {
          ok: true,
          value: { by, automatic: false, ...(note === undefined ? {} : { note }), ...(tags ? { tags } : {}), ...(data ? { data } : {}), ...(attachments ? { attachments } : {}) },
        }),
      sendBack: (to, note, more) =>
        Effect.suspend(() =>
          memory.rewind(to, note, more) ? after(() => undefined) : Effect.die(`The run cannot go back to "${to}": it is no step that has finished`),
        ),
      signal: (name, value) =>
        Effect.suspend(() => {
          const refused = memory.signal(name, value);
          return refused === undefined ? after(() => undefined) : Effect.die(`The signal "${name}" was refused: ${refused}`);
        }),
      finishChild: (name, value) => answer(name, { ok: true, value }),
      failChild: (name, error) => answer(name, { ok: false, error }),
      passTime: (duration) =>
        Effect.gen(function* () {
          let left = Duration.toMillis(duration);
          // From one timer to the next, since what the run does then may set another.
          for (;;) {
            const next = memory.untilNextTimer();
            const rings = next !== undefined && next <= left;
            const ms = rings ? next : left;
            yield* moveClock(ms);
            const now = yield* after(() => memory.passTime(ms));
            if (!rings) return now;
            left -= ms;
          }
        }),
      rerun: after(memory.rerun),
    };
  });

/** What a test of a factory says. The rest comes from the factory. */
export interface FactoryTestOptions<I, ArmName extends string> extends TestHostOptions, OtherServices, Pick<MemoryRunOptions, "runId" | "title" | "maxAttempts" | "workspaceId"> {
  readonly input: I;
  /** The arm that the run tries. The first one by default. */
  readonly arm?: ArmName;
}

/**
 * A run of a factory, with what the factory gives it: the settings of an arm, the rubric, the pass mark and who approves.
 * The test plays the agents, by their names or by the names of the steps that ask them:
 *
 *     const test = yield* testFactory(editorial, { arm: "dry", input: { audience: "anglers" }, agent: { writer: "A draft" } });
 */
export const testFactory = <I, O, ArmName extends string>(
  factory: Factory<I, O, ArmName>,
  { arm, ...options }: FactoryTestOptions<I, NoInfer<ArmName>>,
): Effect.Effect<WorkflowTest<O>> =>
  Effect.gen(function* () {
    const { workflow, rubric, arms, approvalMode, autoApproveMinScore } = factory;
    const shared = whatItShares(factory);
    if (shared !== undefined) return yield* Effect.die(shared);
    const { id: armId, config } = (arm === undefined ? arms[0] : yield* armNamed(factory, arm)) ?? { id: "default", config: {} };
    return yield* testWorkflow(workflow, {
      ...options,
      armId,
      arm: config,
      rubric: JSON.stringify(rubric.criteria),
      passMark: rubric.passMark,
      approvalMode,
      ...(autoApproveMinScore === undefined ? {} : { autoApproveMinScore }),
    });
  });

/** What a run has done, as `runs.entries` or `memoryRun` lists it. */
export interface RunHistory extends Pick<MemoryRunOptions, "arm" | "rubric" | "passMark" | "workspaceId"> {
  readonly input: Schema.Json;
  readonly entries: ReadonlyArray<{
    readonly name: string;
    readonly kind: EntryKind;
    readonly status?: string;
    readonly finishedSeq?: number | null;
    readonly outcome?: EntryOutcome | null;
  }>;
}

export interface Replayed {
  /** Whether the run could go on with this code: nothing is left out and nothing fails. */
  readonly fits: boolean;
  /** What the workflow asks for next, unless it ends. */
  readonly next?: string;
  /** The first finished entry it no longer asks for, whose work may be done again. A run that was sent back may have one for good reason. */
  readonly leftOut?: string;
  /** What the run would fail with. */
  readonly error?: EntryError;
}

const THE_END = "the-end-of-the-replay";

/** Replay what a run has done through changed code, to see before a deploy whether that code still fits it. Carries nothing out. */
export const replayRun = (workflow: AnyWorkflow, { input, entries, passMark = DEFAULT_PASS_MARK, ...more }: RunHistory): Effect.Effect<Replayed> =>
  Effect.gen(function* () {
    let found: Replayed = { fits: true };
    const stop = new JournalError({ reason: "lease_lost", message: "The replay is over" });
    const asked = (name: string, leftOut: string | undefined) =>
      Effect.suspend(() => {
        const next = name === THE_END ? {} : { next: name };
        found = { ...found, ...next, ...(leftOut === undefined ? {} : { fits: false, leftOut }) };
        return stop;
      });
    const finished = entries
      .flatMap(({ name, kind, status, finishedSeq, outcome }) => (finishedSeq && outcome && status !== "forgotten" ? [{ name, kind, outcome, finishedSeq }] : []))
      .sort((a, b) => a.finishedSeq - b.finishedSeq);
    const { name, version } = workflow;
    const journal: RunJournal = {
      runId: "replay",
      attempt: 1,
      open: Effect.succeed({ workflow: { name, version }, title: "Replay", input, arm: {}, passMark, finished, ...more }),
      startStep: (step) => asked(step.name, step.insteadOf),
      askWait: (wait, insteadOf) => asked(wait.name, insteadOf),
      finishStep: () => stop,
      stopStep: () => stop,
      leave: () => stop,
      finish: ({ outcome }) =>
        Effect.suspend(() => {
          if (!outcome.ok) found = { ...found, fits: false, error: outcome.error };
          return stop;
        }),
    };
    // Asks for one thing more, so that what is left out before the end is found too.
    const andThenSome = (ready: AnyWorkflow) =>
      makeWorkflow(name, { version, input: Schema.Json }, (given, run) =>
        Effect.flatMap(callWorkflow(ready, given, run), (outcome) => {
          if (!outcome.ok) found = { fits: false, error: outcome.error };
          return waitForSignal(THE_END, Schema.Json);
        }),
      );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const ready = yield* Effect.orDie(built(workflow, yield* buildSite));
        yield* Effect.ignore(runWorkflow(andThenSome(ready), { journal, host: testHost() }));
      }),
    );
    return found;
  });

/** What a test says of a run under review. The rest is made up. */
export interface TestReview extends Partial<Omit<ReviewProps, "run" | "review" | "settings">> {
  readonly run?: Partial<ReviewSubject["run"]>;
  /** The review that waits; null when none does. */
  readonly review?: Partial<NonNullable<ReviewSubject["review"]>> | null;
  readonly settings?: Partial<ReviewSettings>;
}

/**
 * What a review page is given, of a run that waits for its review unless the test says otherwise:
 *
 * ```ts
 * const scene = yield* HtmlScene.make(FilmReview, reviewProps({ show: "The draft" }));
 * ```
 */
export const reviewProps = ({ run, review = {}, settings, ...more }: TestReview = {}): ReviewProps => ({
  run: {
    id: "run_1",
    factoryId: "factory",
    title: "A run",
    status: "waiting-human-review",
    ended: false,
    armId: "default",
    input: {},
    score: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...run,
  },
  page: null,
  show: null,
  surface: null,
  review: review && { approvalId: "appr_1", name: "review", steps: [], sendsBackTo: null, ...review },
  steps: [],
  files: [],
  main: [],
  annotations: [],
  compareWith: null,
  stillMaking: 0,
  settings: { ...DEFAULT_REVIEW_SETTINGS, ...settings },
  sending: false,
  attachments: [],
  attaching: false,
  ...more,
});

/** What a test says of two results side by side. The rest is made up. */
export interface TestComparison extends Partial<Omit<CompareProps, "a" | "b" | "settings">> {
  readonly a?: Partial<ComparedResult>;
  readonly b?: Partial<ComparedResult>;
  readonly settings?: Partial<ReviewSettings>;
}

/** What a comparison page is given: `HtmlScene.make(FilmComparison, compareProps({ a: { show: "One" }, b: { show: "Other" } }))`. */
export const compareProps = ({ a, b, settings, ...more }: TestComparison = {}): CompareProps => ({
  id: "cmp_1",
  factoryId: "factory",
  title: "A run",
  page: null,
  input: {},
  a: { files: [], show: null, ...a },
  b: { files: [], show: null, ...b },
  settings: { ...DEFAULT_REVIEW_SETTINGS, ...settings },
  sending: false,
  ...more,
});
