/** Defining a workflow: ordinary Effect code whose named steps and waits are remembered. */
import { type Context, Effect, Exit, identity, type Layer, Predicate, Schema, type Scope } from "effect";
import { Workflow as EffectWorkflow, type WorkflowEngine } from "effect/workflow";
import { acceptedBy, type WorkflowSchemas } from "./accepted-value";
import type { Agent } from "./agent";
import { acceptedSettings, readSettings, type Settings } from "./arm-settings";
import { describeFailure } from "./failure";
import { type EntryOutcome, workflowKey, type WorkflowRef } from "./protocol";
import { type Run, type RunContext, type RunInfo, type Shown, type StepContext, WorkflowRun } from "./runtime";
import { outcomeOf, type SavedAs, savedJson, savedWith } from "./values";

/** What a layer of workflows may leave open: all of this is there while a run is carried out. */
export type RunServices = WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance | WorkflowRun | RunContext | StepContext;

/** The layer of a workflow could not be built, or has no code for it. */
export class LayerFailed extends Schema.TaggedError<LayerFailed>()("LayerFailed", {
  workflow: Schema.String,
  signature: Schema.tag("layer_failed"),
  message: Schema.String,
}) {}

/** The code of one Effect workflow, from the JSON it is given to how it ended. */
export type EffectWorkflowCode = (input: Schema.Json, executionId: string) => Effect.Effect<EntryOutcome, never, EngineServices>;

/** Where layers are built: those that several workflows share are built once, and none outlasts its scope. */
export interface BuildSite {
  readonly services: Context.Context<RunServices>;
  readonly memoMap: Layer.MemoMap;
  readonly scope: Scope.Scope;
  /** The code that was registered so far, by `name@version`. */
  readonly found: ReadonlyMap<string, EffectWorkflowCode>;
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

// A string rather than a symbol, so a plugin that loaded its own copy of this package is still recognised.
const TypeId = "~@factorify/sdk/Workflow";

export type EngineServices = WorkflowRun | RunContext | WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance;
type Carry = (input: Schema.Json, run: RunInfo, shown?: Shown) => Effect.Effect<EntryOutcome, never, EngineServices>;

/** What a workflow's code may require: the run, and what `effect/workflow` itself uses. */
export type WorkflowServices = EngineServices | Scope.Scope;

/** A workflow whose input and output are not known, as a registry holds it. */
export interface AnyWorkflow extends WorkflowRef {
  readonly [TypeId]: Carry;
  readonly agents?: ReadonlyArray<Agent>;
  readonly schemas?: () => WorkflowSchemas;
  /** What stands behind one that was made with Effect's own `Workflow.make`. */
  readonly effect?: EffectCode;
}

/** A workflow: what a run of it takes, what it answers with, what an arm may set, and the agents an arm may change. */
export interface Workflow<Input, Output, ArmSettings extends object = object, AgentName extends string = string> extends AnyWorkflow {
  readonly input: SavedAs<Input>;
  readonly output: SavedAs<Output>;
  readonly agents: ReadonlyArray<Agent<AgentName>>;
  /** For the type checker alone: the settings as an arm writes them. */
  readonly "~settings"?: ArmSettings;
}

export const isWorkflow = <A>(value: A): value is A & AnyWorkflow => Predicate.hasProperty(value, TypeId);

/** What makes a workflow of something that can carry out a run. */
export const carriedOutBy = (carry: Carry): Pick<AnyWorkflow, typeof TypeId> => ({ [TypeId]: carry });

/** Call the workflow once, from the top. Only the engine does this. */
export const callWorkflow = (workflow: AnyWorkflow, input: Schema.Json, run: RunInfo, shown?: Shown) => workflow[TypeId](input, run, shown);

export interface WorkflowOptions<I, IEncoded, O = Schema.Json, OEncoded = Schema.Json, AgentName extends string = never, S extends Settings = Record<never, never>> {
  /** Raise it when a change to the steps would confuse runs under way; they keep the version they began with. */
  readonly version: number;
  /** What a run is given. `Schema.Struct({})` when its title is enough. */
  readonly input: Schema.Codec<I, IEncoded>;
  /**
   * What it returns, for a parent run and for whoever reads the result. Without it, that is any JSON. `TextOf("text/csv")`
   * and `FileOf("video/mp4")` say of which type a text or a file is. Text is kept as Markdown unless this says otherwise.
   */
  readonly output?: Schema.Codec<O, OEncoded>;
  /** The agents that its steps ask. An arm can change these and no others. */
  readonly agents?: ReadonlyArray<Agent<AgentName>>;
  /**
   * What an arm may vary, each with its schema: `{ tone: Schema.Literals(["direct", "dry"]) }`. The code finds them in
   * `run.settings`. An arm must set each one that has no default. A default comes after the schema:
   * `.pipe(Schema.withDecodingDefaultKey(Effect.succeed("direct")))`.
   */
  readonly settings?: S;
}

/** What a workflow does, from its input to its output. */
type WorkflowCode<I, O, E, S> = (input: I, run: Run<S>) => Effect.Effect<O, E, WorkflowServices>;

/**
 * Define a workflow. Its code is called from the top every time a worker takes up the run, and every
 * named step and wait that is finished answers at once. So work and anything random or timed belongs
 * inside a step; between steps the code only decides what comes next.
 */
export function workflow<I, IEncoded, E, O = Schema.Json, OEncoded = Schema.Json, const AgentName extends string = never, S extends Settings = Record<never, never>>(
  name: string,
  options: WorkflowOptions<I, IEncoded, O, OEncoded, AgentName, S>,
  code: WorkflowCode<I, NoInfer<O>, E, Schema.Struct.Type<S>>,
): Workflow<I, O, Schema.Struct.Encoded<S>, AgentName>;
export function workflow<I, IEncoded, E, O, OEncoded, AgentName extends string, S extends Settings>(
  name: string,
  options: WorkflowOptions<I, IEncoded, O, OEncoded, AgentName, S>,
  code: WorkflowCode<I, O | Schema.Json, E, Schema.Struct.Type<S> | Record<never, never>>,
): Workflow<I, O | Schema.Json, Schema.Struct.Encoded<S>, AgentName> {
  const { version, agents = [], settings } = options;
  // The types say it too, but nothing checks those before a vertical is loaded.
  for (const [field, given] of [["input", options.input], ["output", options.output ?? Schema.Json], ...Object.entries(settings ?? {})] as const) {
    if (Schema.isSchema(given)) continue;
    const orEmpty = field === "input" ? ", or Schema.Struct({}) when the title of a run is enough" : "";
    throw new TypeError(`The workflow "${name}" needs a schema for its ${field}, such as Schema.Struct({ topic: Schema.String })${orEmpty}`);
  }
  const input = savedWith(options.input);
  const output: SavedAs<O | Schema.Json> = options.output ? savedWith(options.output) : savedJson;
  return {
    name,
    version,
    input,
    output,
    agents,
    schemas: () => ({
      input: acceptedBy(options.input),
      output: options.output && acceptedBy(options.output),
      settings: settings && acceptedSettings(settings),
    }),
    [TypeId]: (given, info, shown = identity) =>
      Effect.gen(function* () {
        const decoded = yield* input.decode(given, "input");
        // By the schemas of this version, which is the one that the run was created for.
        const read = settings ? yield* readSettings(settings, workflowKey({ name, version }), info) : {};
        const run = { ...info, arm: shown(info.arm), settings: shown(read) };
        const { mistaken } = yield* WorkflowRun;
        // The mistake first, so that code which makes one before it waits for anything is stopped there too.
        return yield* Effect.raceFirst(mistaken, code(decoded, run));
      }).pipe(
        Effect.flatMap(output.encode),
        // Runs compensations when the workflow failed, before its outcome is known to anyone.
        EffectWorkflow.intoResult,
        Effect.map((result): EntryOutcome => {
          if (result._tag === "Suspended") {
            return { ok: false, error: { signature: "workflow_mistake", message: "The workflow suspended itself. Use sleep, waitForSignal or humanReview" } };
          }
          return Exit.isSuccess(result.exit) ? outcomeOf(result.exit.value) : { ok: false, error: describeFailure(result.exit.cause) };
        }),
      ),
  };
}
