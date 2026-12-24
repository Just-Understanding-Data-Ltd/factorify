/** What the functions authors call ask of the engine that runs the workflow. */
import { Context, type Duration, type Effect, type Schema, type Scope } from "effect";
import type { Settings } from "./arm-settings";
import type { StepFailed, TypedFailure } from "./failure";
import type { StepError, StepReport, StepTools } from "./journal";
import type { Feedback, PublishedRef, Wait } from "./protocol";

/** The run a workflow is called for. */
export interface RunInfo {
  readonly runId: string;
  readonly title: string;
  /** Everything the arm this run tries is set to, as it is stored. A workflow that declares its `settings` reads them from `run.settings`. */
  readonly arm: Schema.JsonObject;
  /** The id of that arm, when the control plane says it. */
  readonly armId: string | undefined;
  /** The factory's criteria as they stood when the run was created, as JSON text. */
  readonly rubric: string | undefined;
  /** The score from which a verdict passes, as it stood when the run was created. */
  readonly passMark: number;
}

/** A run as the code of its workflow is given it. */
export interface Run<Settings> extends RunInfo {
  /** What its arm sets of the workflow's `settings`, checked, and with the defaults of the rest. */
  readonly settings: Settings;
}

/** Stands between a workflow's code and the settings it is given: the same settings, so that a test can tell which of them are read. */
export type Shown = <A extends object>(settings: A) => A;

/** The run under way, for code that is not given it as an argument: `const { title, settings } = yield* RunContext`. Also there inside a step. */
export class RunContext extends Context.Service<
  RunContext,
  RunInfo & {
    /** What its arm sets, by the same schemas that the factory has as its `settings`: `const { tone } = yield* settings(Look)`. */
    readonly settings: <S extends Settings>(settings: S) => Effect.Effect<Schema.Struct.Type<S>>;
  }
>()("@factorify/sdk/runtime/RunContext") {}

/** What a step's handler may use while it runs. */
export class StepContext extends Context.Service<
  StepContext,
  {
    readonly runId: string;
    readonly step: string;
    readonly attempt: number;
    /** The settings of the arm this run tries. */
    readonly arm: Schema.JsonObject;
    /**
     * The same each time this step runs, for a service that must not do the same paid thing twice. Also after the
     * run was sent back: the steps after the one it went back to are done again, and must not pay again. Where the
     * step should then do new work, add a hash of what it sends and of `feedback`.
     */
    readonly idempotencyKey: string;
    /** An earlier attempt started this step and did not finish it: files it made and things it did may remain. */
    readonly startedBefore: boolean;
    /** Present when the run was sent back to this step: what was asked for, and what the step made before. */
    readonly feedback: Feedback | undefined;
    /** Record money spent. It is reported even when the step then fails. */
    readonly addCost: StepReport["addCost"];
    /** Link this run to something the step created elsewhere; saved with the step's outcome. */
    readonly publishRef: (ref: PublishedRef) => Effect.Effect<PublishedRef, StepError>;
    readonly tools: StepTools;
  }
>()("@factorify/sdk/runtime/StepContext") {}

export interface Produced {
  readonly value: Schema.Json;
  readonly score?: number;
  readonly blockers?: number;
}

export interface NamedStep {
  readonly name: string;
  readonly kind: "step" | "eval";
  readonly needs: ReadonlyArray<string>;
  /** How long `perform` may take. */
  readonly timeout?: Duration.Input | undefined;
  /** Its name in the idempotency key, for something that has a name of its own for each try. */
  readonly keyName?: string | undefined;
  readonly perform: Effect.Effect<Produced, StepError | TypedFailure, StepContext | Scope.Scope>;
}

/** The run under way, which every named step and wait belongs to. The engine provides it. */
export class WorkflowRun extends Context.Service<
  WorkflowRun,
  {
    readonly info: RunInfo;
    /** Dies when something is wrong with the workflow's code. */
    readonly mistaken: Effect.Effect<never>;
    readonly step: (step: NamedStep) => Effect.Effect<Schema.Json, StepFailed>;
    readonly wait: (wait: Wait) => Effect.Effect<Schema.Json, StepFailed>;
  }
>()("@factorify/sdk/runtime/WorkflowRun") {}
