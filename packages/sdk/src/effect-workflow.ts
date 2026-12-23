/**
 * Lets a workflow use `effect/workflow` directly: an Activity is a step, a DurableDeferred a signal, and
 * a DurableClock a timer. A failure keeps its type, so catching it works the same on a replay.
 */
import { Cause, Deferred, Duration, Effect, Exit, Option, Schema, type Scope } from "effect";
import { WorkflowEngine, Workflow } from "effect/workflow";
import type { Attempt } from "./attempt";
import { describeFailure, MAX_MESSAGE_CHARS } from "./failure";
import { StepError } from "./journal";
import type { EntryOutcome } from "./protocol";
import { isJson, outcomeOf } from "./values";

/** What the engine is given of an Activity: its schemas have already been applied to what it gives. */
interface EncodedActivity {
  readonly name: string;
  readonly executeEncoded: Effect.Effect<Schema.Json | undefined, Schema.Json, Scope.Scope | WorkflowEngine.WorkflowInstance>;
}

const TYPED_FAILURE = "activity_failed";
const decodeFailure = Schema.decodeOption(Schema.fromJsonString(Schema.Json));

const describe = <E>(cause: Cause.Cause<E>): StepError => {
  const failed = cause.reasons.find(Cause.isFailReason);
  if (!failed || !isJson(failed.error)) return new StepError(describeFailure(cause));
  const message = JSON.stringify(failed.error);
  // Cut short it could not be read again, and the workflow could not catch it.
  return message.length > MAX_MESSAGE_CHARS
    ? new StepError({
        signature: "value_too_large",
        message: `The typed failure is ${message.length} characters as JSON; at most ${MAX_MESSAGE_CHARS} are kept. Fail with less, and put large output in a file`,
      })
    : new StepError({ signature: TYPED_FAILURE, message });
};

/** The encoded exit that an outcome stands for. */
const exitOf = (outcome: EntryOutcome): Exit.Exit<Schema.Json, Schema.Json> => {
  if (outcome.ok) return Exit.succeed(outcome.value);
  const failure = outcome.error.signature === TYPED_FAILURE ? decodeFailure(outcome.error.message) : Option.none();
  return Option.isSome(failure) ? Exit.fail(failure.value) : Exit.die(outcome.error);
};

// Schema.Void encodes to undefined, which JSON does not have.
const jsonOf = <A>(value: A): Effect.Effect<Schema.Json, StepError> => {
  const encoded = value ?? null;
  return isJson(encoded) ? Effect.succeed(encoded) : new StepError({ signature: "value_not_json", message: "The value does not encode to JSON" });
};

/** Where the result of a deferred that the run completes itself is kept, apart from the signal of that name. */
const resultName = (deferred: string) => `${deferred}/result`;

export const makeWorkflowEngine = (attempt: Attempt, runId: string): WorkflowEngine.WorkflowEngine["Service"] => {
  const unsupported = (what: string) => attempt.mistake(`${what} is not available here`);
  const clocks = new Map<string, number>();
  /** Deferreds the workflow awaits, with what completes them from inside the run. */
  const awaited = new Map<string, Deferred.Deferred<EntryOutcome>>();

  const activityExecute = (activity: EncodedActivity, tries: number) =>
    Effect.gen(function* () {
      const { workflow } = yield* WorkflowEngine.WorkflowInstance;
      const name = tries === 1 ? activity.name : `${activity.name}#${tries}`;
      yield* attempt.claim(name);
      const outcome = yield* attempt.step({
        name,
        kind: "step",
        needs: [],
        perform: activity.executeEncoded.pipe(
          Effect.provideService(WorkflowEngine.WorkflowInstance, WorkflowEngine.WorkflowInstance.initial(workflow, runId)),
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : describe(cause))),
          Effect.flatMap(jsonOf),
          Effect.map((value) => ({ value })),
        ),
      });
      return new Workflow.Complete({ exit: exitOf(outcome) });
    });

  return WorkflowEngine.makeUnsafe({
    register: () => Effect.void,
    execute: () => unsupported("Executing another effect/workflow Workflow (use runChild)"),
    poll: () => Effect.succeedNone,
    interrupt: () => unsupported("Interrupting a workflow"),
    interruptUnsafe: () => unsupported("Interrupting a workflow"),
    resume: () => Effect.void,
    activityExecute,
    scheduleClock: (_workflow, { clock }) =>
      Effect.sync(() => {
        clocks.set(clock.deferred.name, Duration.toMillis(clock.duration));
      }),
    deferredResult: ({ name }) =>
      Effect.gen(function* () {
        const durationMs = clocks.get(name);
        const kind = durationMs === undefined ? "signal" : "timer";
        // Whichever completed it first: the run itself, or a signal from outside.
        const before = yield* attempt.recall({ name: resultName(name), kind: "step" }, { name, kind });
        if (Option.isSome(before)) return Option.some(exitOf(before.value));
        // A race looks for a result from before; only its own branches can give it one now.
        if (name.startsWith("raceAll/")) return Option.none();
        const fromInside = awaited.get(name) ?? (yield* Deferred.make<EntryOutcome>());
        if (!awaited.has(name)) {
          awaited.set(name, fromInside);
          yield* attempt.claim(name);
        }
        const fromOutside = attempt.wait(durationMs === undefined ? { kind: "signal", name } : { kind: "timer", name, durationMs });
        // Interruptible, or a compensation that waits here could not be put down.
        return Option.some(exitOf(yield* Effect.interruptible(Effect.raceFirst(fromOutside, Deferred.await(fromInside)))));
      }),
    deferredDone: ({ executionId, deferredName, exit }) => {
      if (executionId !== runId) return unsupported("Completing another run's deferred");
      return Effect.gen(function* () {
        const outcome = yield* Effect.match(Exit.isSuccess(exit) ? jsonOf(exit.value) : describe(exit.cause), {
          onSuccess: outcomeOf,
          onFailure: ({ signature, message }): EntryOutcome => ({ ok: false, error: { signature, message } }),
        });
        yield* attempt.record(resultName(deferredName), outcome);
        const waiting = awaited.get(deferredName);
        if (waiting) yield* Deferred.succeed(waiting, outcome);
      });
    },
  });
};
