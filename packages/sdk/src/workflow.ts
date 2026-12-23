/** Defining a workflow: ordinary Effect code whose named steps and waits are remembered. */
import { Effect, Exit, Predicate, Schema, type Scope } from "effect";
import { Workflow as EffectWorkflow, type WorkflowEngine } from "effect/workflow";
import { describeFailure } from "./failure";
import type { EntryOutcome, WorkflowRef } from "./protocol";
import { type RunInfo, WorkflowRun } from "./runtime";
import { outcomeOf, type SavedAs, savedJson, savedWith } from "./values";

// A string rather than a symbol, so a plugin that loaded its own copy of this package is still recognised.
const TypeId = "~@factorify/sdk/Workflow";

type EngineServices = WorkflowRun | WorkflowEngine.WorkflowEngine | WorkflowEngine.WorkflowInstance;

/** What a workflow's code may require: the run, and what `effect/workflow` itself uses. */
export type WorkflowServices = EngineServices | Scope.Scope;

/** A workflow whose input and output are not known, as a registry holds it. */
export interface AnyWorkflow extends WorkflowRef {
  readonly [TypeId]: (input: Schema.Json, run: RunInfo) => Effect.Effect<EntryOutcome, never, EngineServices>;
}

export interface Workflow<I, O> extends AnyWorkflow {
  readonly input: SavedAs<I>;
  readonly output: SavedAs<O>;
}

export const isWorkflow = <A>(value: A): value is A & AnyWorkflow => Predicate.hasProperty(value, TypeId);

/** Call the workflow once, from the top. Only the engine does this. */
export const callWorkflow = (workflow: AnyWorkflow, input: Schema.Json, run: RunInfo) => workflow[TypeId](input, run);

export interface WorkflowOptions<I, IEncoded> {
  /** Raise it when a change to the steps would confuse runs under way; they keep the version they began with. */
  readonly version: number;
  readonly input: Schema.Codec<I, IEncoded>;
}

/** What a workflow does, from its input to its output. */
export type WorkflowCode<I, O, E> = (input: I, run: RunInfo) => Effect.Effect<O, E, WorkflowServices>;

/**
 * Define a workflow. Its code is called from the top every time a worker takes up the run, and every
 * named step and wait that is finished answers at once. So work and anything random or timed belongs
 * inside a step; between steps the code only decides what comes next.
 *
 * What it returns must be JSON, which is all a parent run then knows of it, unless an `output` schema
 * says more.
 */
export function workflow<I, IEncoded, O, OEncoded, E>(
  name: string,
  options: WorkflowOptions<I, IEncoded> & { readonly output: Schema.Codec<O, OEncoded> },
  code: WorkflowCode<I, O, E>,
): Workflow<I, O>;
export function workflow<I, IEncoded, E>(
  name: string,
  options: WorkflowOptions<I, IEncoded> & { readonly output?: undefined },
  code: WorkflowCode<I, Schema.Json, E>,
): Workflow<I, Schema.Json>;
export function workflow<I, IEncoded, O, OEncoded, E>(
  name: string,
  options: WorkflowOptions<I, IEncoded> & { readonly output?: Schema.Codec<O, OEncoded> | undefined },
  code: WorkflowCode<I, O | Schema.Json, E>,
): Workflow<I, O | Schema.Json> {
  const input = savedWith(options.input);
  const output: SavedAs<O | Schema.Json> = options.output ? savedWith(options.output) : savedJson;
  return {
    name,
    version: options.version,
    input,
    output,
    [TypeId]: (given, run) =>
      input.decode(given, "input").pipe(
        // The mistake first, so that code which makes one before it waits for anything is stopped there too.
        Effect.flatMap((decoded) => WorkflowRun.use(({ mistaken }) => Effect.raceFirst(mistaken, code(decoded, run)))),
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
