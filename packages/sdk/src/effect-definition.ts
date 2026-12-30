/**
 * Takes a workflow as Effect writes it: a definition made with `Workflow.make`, and the layer that `toLayer` makes of its code.
 *
 * `toLayer` does nothing but register the code with an engine. So a layer is built once against an engine that only keeps what
 * is registered, and the code is then called for each run, with the services its layer was built with.
 */
import { Cause, Context, Effect, Exit, Layer, RcRef, Schema, Scope } from "effect";
import { Workflow as EffectWorkflow, WorkflowEngine } from "effect/workflow";
import { acceptedBy } from "./accepted-value";
import type { Agent } from "./agent";
import { Version } from "./annotations";
import { acceptedSettings, readSettings, type Settings } from "./arm-settings";
import { describeFailure, typedFailure, WorkflowMistake } from "./failure";
import { type EntryError, type EntryOutcome, workflowKey } from "./protocol";
import { RunContext, StepContext, WorkflowRun } from "./runtime";
import { outcomeOf, readFrom, savedWith, type Unaided, writtenAs } from "./values";
import { type AnyWorkflow, carriedOutBy, type EngineServices, type Workflow } from "./workflow";

/** What a layer of workflows may leave open: all of this is there while a run is carried out. */
export type RunServices = WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance | WorkflowRun | RunContext | StepContext;

/** A workflow made with `Workflow.make`. The control plane, a test and a parent run read its values without its layer, so its schemas ask for no services. */
export interface AnyDefinition extends EffectWorkflow.Any {
  readonly payloadSchema: EffectWorkflow.AnyStructSchema & Unaided;
  readonly successSchema: Schema.Top & Unaided;
  readonly errorSchema: Schema.Top & Unaided;
}
export interface EffectDefinition<I, O> extends AnyDefinition {
  readonly payloadSchema: EffectWorkflow.AnyStructSchema & Unaided & { readonly Type: I };
  readonly successSchema: Schema.Top & Unaided & { readonly Type: O };
}

/** The layer of a workflow could not be built, or has no code for it. */
export class LayerFailed extends Schema.TaggedError<LayerFailed>()("LayerFailed", {
  workflow: Schema.String,
  signature: Schema.tag("layer_failed"),
  message: Schema.String,
}) {}

/** The code of one workflow, from the JSON it is given to how it ended. Its types are closed over where `register` still knows them. */
type Code = (input: Schema.Json, executionId: string) => Effect.Effect<EntryOutcome, never, EngineServices>;

/** Where layers are built: those that several workflows share are built once, and none outlasts its scope. */
export interface BuildSite {
  readonly services: Context.Context<RunServices>;
  readonly memoMap: Layer.MemoMap;
  readonly scope: Scope.Scope;
  /** The code that was registered so far, by `name@version`. */
  readonly found: ReadonlyMap<string, Code>;
}

/** What stands behind a workflow of Effect's. */
export interface EffectCode {
  readonly definition: EffectWorkflow.Any;
  /** What its code is made of. Two workflows are the same when these are. */
  readonly madeOf: ReadonlyMap<string, object | string>;
  /** The same with its code, found in its layer. One that has it already answers with itself. */
  readonly build: (site: BuildSite) => Effect.Effect<AnyWorkflow, LayerFailed, Scope.Scope>;
  /** The same with the code of another layer, for a test. */
  readonly withLayer: <E>(layer: Layer.Layer<never, E, RunServices>) => AnyWorkflow;
}

const keyOf = (definition: EffectWorkflow.Any): string => workflowKey({ name: definition._tag, version: Context.get(definition.annotations, Version) });

const SUSPENDED: EntryError = { signature: "workflow_mistake", message: "The workflow suspended itself. Wait for a DurableDeferred or a DurableClock" };

/** A service that is asked for where there is none. Its fields say so, because the type of a layer cannot. */
const outside = (message: string): never => {
  throw new WorkflowMistake({ message });
};
const NO_STEP = "StepContext, and so command, askAgent and publishFile, is only there inside an Activity or a step";
const noStep: StepContext["Service"] = {
  get runId() { return outside(NO_STEP); },
  get step() { return outside(NO_STEP); },
  get attempt() { return outside(NO_STEP); },
  get arm() { return outside(NO_STEP); },
  get idempotencyKey() { return outside(NO_STEP); },
  get startedBefore() { return outside(NO_STEP); },
  get feedback() { return outside(NO_STEP); },
  get addCost() { return outside(NO_STEP); },
  get publishRef() { return outside(NO_STEP); },
  get recordPart() { return outside(NO_STEP); },
  get tools() { return outside(NO_STEP); },
};
const NO_RUN = "A layer is built before there is a run. Ask for what is of the run in the code of the workflow";
const noRun: RunContext["Service"] & WorkflowRun["Service"] = {
  get runId() { return outside(NO_RUN); },
  get title() { return outside(NO_RUN); },
  get arm() { return outside(NO_RUN); },
  get armId() { return outside(NO_RUN); },
  get rubric() { return outside(NO_RUN); },
  get passMark() { return outside(NO_RUN); },
  get workspaceId() { return outside(NO_RUN); },
  get settings() { return outside(NO_RUN); },
  get info() { return outside(NO_RUN); },
  get mistaken() { return outside(NO_RUN); },
  get wait() { return outside(NO_RUN); },
};
const noEngine = () => Effect.die(new WorkflowMistake({ message: NO_RUN }));

/** An engine that runs nothing and keeps the code that is registered. */
const collector = (found: Map<string, Code>): WorkflowEngine.WorkflowEngine["Service"] =>
  WorkflowEngine.WorkflowEngine.of({
    ...WorkflowEngine.makeUnsafe({
      register: noEngine,
      execute: noEngine,
      poll: noEngine,
      interrupt: noEngine,
      interruptUnsafe: noEngine,
      resume: noEngine,
      activityExecute: noEngine,
      deferredResult: noEngine,
      deferredDone: noEngine,
      scheduleClock: noEngine,
    }),
    register: <Name extends string, Payload extends EffectWorkflow.AnyStructSchema, Success extends Schema.Top, Error extends Schema.Top, R>(
      definition: EffectWorkflow.Workflow<Name, Payload, Success, Error>,
      execute: (payload: Payload["Type"], executionId: string) => Effect.Effect<Success["Type"], Error["Type"], R>,
    ) =>
      Effect.gen(function* () {
        type OfRun = WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance | EffectWorkflow.Execution<Name> | Scope.Scope;
        const services = yield* Effect.context<Exclude<R, OfRun> | Payload["DecodingServices"] | Success["EncodingServices"] | Error["EncodingServices"]>();
        const failureOf = (cause: Cause.Cause<Error["Type"]>): Effect.Effect<EntryError, never, Error["EncodingServices"]> => {
          const failed = cause.reasons.find(Cause.isFailReason);
          if (failed === undefined) return Effect.succeed(describeFailure(cause));
          return Effect.match(writtenAs(definition.errorSchema, failed.error), {
            onSuccess: (written) => describeFailure(Cause.fail(typedFailure(written))),
            // It fails with what its own schema does not allow, which is better told than hidden by that.
            onFailure: () => describeFailure(cause),
          });
        };
        const isOwn = Schema.is(definition.errorSchema);
        /** `SuspendOnFailure`: it has failed, nothing is undone, and a person can run it again from there. Effect gives its failure as a defect. */
        const suspendedBy = (cause: Cause.Cause<never>) => {
          const [failure] = cause.reasons.flatMap((reason) => (Cause.isDieReason(reason) && isOwn(reason.defect) ? [reason.defect] : []));
          return failureOf(failure === undefined ? cause : Cause.fail(failure));
        };
        found.set(keyOf(definition), (input, executionId) =>
          Effect.gen(function* () {
            const payload = yield* Effect.orDie(readFrom(definition.payloadSchema, input, "input"));
            const { mistaken } = yield* WorkflowRun;
            // The mistake first, so that code which makes one before it waits for anything is stopped there too.
            const value = yield* Effect.raceFirst(mistaken, execute(payload, executionId));
            return yield* Effect.orDie(writtenAs(definition.successSchema, value));
          }).pipe(
            // Runs compensations when the workflow failed, before its outcome is known to anyone.
            EffectWorkflow.intoResult,
            Effect.flatMap((result): Effect.Effect<EntryOutcome, never, Error["EncodingServices"]> => {
              const failed = Effect.map((error: EntryError): EntryOutcome => ({ ok: false, error }));
              if (result._tag === "Suspended") return failed(result.cause === undefined ? Effect.succeed(SUSPENDED) : suspendedBy(result.cause));
              return Exit.isSuccess(result.exit) ? Effect.succeed(outcomeOf(result.exit.value)) : failed(failureOf(result.exit.cause));
            }),
            // What the run gives comes before what the layer was built with.
            Effect.updateContext((ofRun: Context.Context<EngineServices>) => Context.merge(services, ofRun)),
          ),
        );
      }),
  });

export const buildSite: Effect.Effect<BuildSite, never, Scope.Scope> = Effect.gen(function* () {
  const found = new Map<string, Code>();
  const nothing = EffectWorkflow.make("none", { payload: {}, idempotencyKey: () => "" });
  const services = Context.make(WorkflowEngine.WorkflowEngine, collector(found)).pipe(
    Context.add(WorkflowEngine.WorkflowInstance, WorkflowEngine.WorkflowInstance.initial(nothing, "")),
    Context.add(WorkflowRun, noRun),
    Context.add(RunContext, noRun),
    Context.add(StepContext, noStep),
  );
  return { services, found, memoMap: yield* Layer.makeMemoMap, scope: yield* Scope.Scope };
});

/**
 * The workflow ready to be called: with its code, where that is in a layer. That layer stays open for whoever asked, and for
 * every run that uses it, so it is closed after the last of them.
 */
export const built = (workflow: AnyWorkflow, site: BuildSite): Effect.Effect<AnyWorkflow, LayerFailed, Scope.Scope> => workflow.effect?.build(site) ?? Effect.succeed(workflow);

/** What two workflows are not both made of: nothing when they are one. Each factory makes its own of a definition and a layer that it may share with others. */
export const differencesOf = (one: AnyWorkflow, other: AnyWorkflow): ReadonlyArray<string> => {
  if (one === other) return [];
  if (one.effect === undefined || other.effect === undefined) return ["definition"];
  const [these, those] = [one.effect.madeOf, other.effect.madeOf];
  return [...new Set([...these.keys(), ...those.keys()])].filter((part) => these.get(part) !== those.get(part));
};

/** How long the layer of one workflow may take to be built. */
const LAYER_LIMIT = "1 minute";
const codeOf = <E>(key: string, layer: Layer.Layer<never, E, RunServices>, { services, memoMap, found }: BuildSite): Effect.Effect<Code, LayerFailed, Scope.Scope> =>
  Effect.flatMap(Effect.scope, (scope) => Layer.buildWithMemoMap(layer, memoMap, scope)).pipe(
    Effect.provideContext(services),
    Effect.catchCause((cause) => new LayerFailed({ workflow: key, message: `The layer of ${key} could not be built: ${describeFailure(cause).message}` })),
    Effect.timeoutOrElse({ duration: LAYER_LIMIT, orElse: () => new LayerFailed({ workflow: key, message: `The layer of ${key} was not built after ${LAYER_LIMIT}` }) }),
    Effect.flatMap(() => {
      const code = found.get(key);
      if (code !== undefined) return Effect.succeed(code);
      const others = [...found.keys()].join(", ") || "none";
      return new LayerFailed({ workflow: key, message: `The layer of ${key} has no code for it. It has: ${others}. Call toLayer on the definition that the factory is given, after its annotations` });
    }),
  );

interface EffectWorkflowOptions<I, O, AgentName extends string, E> {
  readonly workflow: EffectDefinition<I, O>;
  readonly layer: Layer.Layer<never, E, RunServices>;
  readonly agents?: ReadonlyArray<Agent<AgentName>> | undefined;
  readonly settings?: Settings | undefined;
}

/** Effect's definition and its layer as the one kind of workflow that a factory, a worker and a test know. What an arm may set, the factory's own `settings` say to the type checker. */
export const effectWorkflow = <I, O, AgentName extends string, E>({ workflow: definition, layer, agents = [], settings }: EffectWorkflowOptions<I, O, AgentName, E>): Workflow<I, O, never, AgentName> => {
  const key = keyOf(definition);
  type Made = Workflow<I, O, never, AgentName>;
  const made = <L>(from: Layer.Layer<never, L, RunServices>, code?: RcRef.RcRef<Code, LayerFailed>): Made => {
    const self: Made = {
      name: definition._tag,
      version: Context.get(definition.annotations, Version),
      input: savedWith(definition.payloadSchema),
      output: savedWith(definition.successSchema),
      agents,
      schemas: () => ({ input: acceptedBy(definition.payloadSchema), output: acceptedBy(definition.successSchema), settings: settings && acceptedSettings(settings) }),
      effect: {
        definition,
        madeOf: new Map<string, object | string>([["definition", definition], ["layer", from], ...Object.entries(settings ?? {}).map(([name, setting]) => [`settings.${name}`, setting] as const)]),
        build: (site) =>
          code
            ? Effect.succeed(self)
            : Effect.gen(function* () {
                const shared = yield* Scope.provide(RcRef.make({ acquire: codeOf(key, from, site), idleTimeToLive: 0 }), site.scope);
                yield* RcRef.get(shared);
                return made(from, shared);
              }),
        withLayer: (other) => made(other),
      },
      ...carriedOutBy((input, info) =>
        Effect.gen(function* () {
          if (code === undefined) return yield* new LayerFailed({ workflow: key, message: `The layer of ${key} was not built` });
          // An arm that does not fit is refused before the code begins, which reads it again from `RunContext`.
          if (settings) yield* readSettings(settings, key, info);
          return yield* (yield* RcRef.get(code))(input, info.runId);
        }).pipe(Effect.scoped, Effect.catch((failed) => Effect.succeed<EntryOutcome>({ ok: false, error: describeFailure(Cause.fail(failed)) }))),
      ),
    };
    return self;
  };
  return made(layer);
};
