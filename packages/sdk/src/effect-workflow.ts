/**
 * Lets a workflow use `effect/workflow` directly: an Activity is a step, a DurableDeferred a signal or a review, a
 * DurableClock a timer, and another workflow's `execute` a child run. A failure keeps its type, so catching it works the
 * same on a replay.
 */
import { Cause, Context, Deferred, Duration, Effect, Exit, Option, Predicate, Schema, type Scope } from "effect";
import { Activity, type DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow";
import { acceptedBy } from "./accepted-value";
import { capabilitiesFor } from "./agent";
import { Asks, ForReview, Needs, RunAs, standsFor, Timeout } from "./annotations";
import type { Attempt } from "./attempt";
import { describeFailure, failedAt, foreseen, type TypedFailure, typedFailure } from "./failure";
import { StepError } from "./journal";
import { EntryNameSchema, type EntryOutcome, isNote, tryName } from "./protocol";
import type { Produced, RunInfo } from "./runtime";
import { isJson, outcomeOf, readFrom, unreadable, writtenAs } from "./values";

/** What the engine is given of an Activity: its schemas have already been applied to what it gives. */
interface EncodedActivity extends Pick<Activity.Any, "name" | "annotations"> {
  readonly executeEncoded: Effect.Effect<Schema.Json | undefined, Schema.Json, Scope.Scope | WorkflowEngine.WorkflowInstance>;
}

/** The type of an Activity and a Deferred, as an engine is given them, leaves out the schemas that they have. */
const schemaOf = <A>(of: A, key: "successSchema" | "errorSchema"): Schema.Constraint | undefined => {
  const found = Predicate.hasProperty(of, key) ? of[key] : undefined;
  return Schema.isSchema(found) ? found : undefined;
};

/** A failure as an activity or a deferred gives it, its schema applied. */
const failWith = <E>(cause: Cause.Cause<E>): Effect.Effect<never, StepError | TypedFailure> => {
  const failed = cause.reasons.find(Cause.isFailReason);
  return Effect.fail(failed && isJson(failed.error) ? typedFailure(failed.error) : new StepError(describeFailure(cause)));
};

/** The encoded exit that an outcome stands for. */
const exitOf = (name: string, outcome: EntryOutcome, errorSchema: Schema.Constraint | undefined): Exit.Exit<Schema.Json, Schema.Json> =>
  outcome.ok
    ? Exit.succeed(outcome.value)
    : Option.match(foreseen(outcome.error, name, errorSchema), { onNone: () => Exit.die(failedAt(name, outcome.error)), onSome: Exit.fail });

// Schema.Void encodes to undefined, which JSON does not have.
const jsonOf = <A>(value: A): Effect.Effect<Schema.Json, StepError> => {
  const encoded = value ?? null;
  return isJson(encoded) ? Effect.succeed(encoded) : new StepError({ signature: "value_not_json", message: "The value does not encode to JSON" });
};

const isScored = Schema.is(Schema.Struct({ score: Schema.Finite, blockers: Schema.Int }));
const isEntryName = Schema.is(EntryNameSchema);
/** Says which entry held a value that its schema refused, where Effect only says that one did. */
const named = (name: string) => Effect.catchDefect((defect) => Effect.die(Schema.isSchemaError(defect) ? unreadable(name, defect) : defect));

/** How a child ended, its values as its own schemas have them. */
type Ended = Workflow.Result<Schema.Top["Type"], Schema.Top["Type"]>;
/** Typed as Effect has the answer of `execute`: nothing where the child was left to itself, or else how it ended. It always is that here. */
const asAnswered = (ended: Ended) => {
  const give: () => void = () => ended;
  return give();
};

export const makeWorkflowEngine = (attempt: Attempt, info: RunInfo): WorkflowEngine.WorkflowEngine["Service"] => {
  const { runId } = info;
  const unsupported = (what: string) => attempt.mistake(`${what} is not available here`);
  const clocks = new Map<string, number>();
  /** Where the result of a deferred that the run completes itself is kept, apart from the signal of that name. A race within an Activity is nobody else's. */
  const resultName = (deferred: string) => (deferred.startsWith("raceAll/") ? attempt.nameHere(`${deferred}/result`) : Effect.succeed(`${deferred}/result`));
  /** Deferreds the workflow awaits, with what completes them from inside the run. */
  const awaited = new Map<string, Deferred.Deferred<EntryOutcome>>();

  const activityExecute = (activity: EncodedActivity, tries: number) =>
    Effect.gen(function* () {
      const { workflow } = yield* WorkflowEngine.WorkflowInstance;
      const name = tryName(activity.name, tries);
      const isVerdict = standsFor(schemaOf(activity, "successSchema")) === "verdict";
      yield* attempt.claim(name);
      const outcome = yield* attempt.step({
        name,
        kind: isVerdict ? "eval" : "step",
        needs: capabilitiesFor(info.arm, Context.get(activity.annotations, Needs), Context.get(activity.annotations, Asks)),
        timeout: Context.get(activity.annotations, Timeout),
        tryOf: tries === 1 ? undefined : activity.name,
        // `Activity.retry` says which try each is, also of the first. Without it nobody does.
        isRetried: Context.getOrUndefined(yield* Effect.context<never>(), Activity.CurrentAttempt) !== undefined,
        perform: activity.executeEncoded.pipe(
          Effect.provideService(WorkflowEngine.WorkflowInstance, WorkflowEngine.WorkflowInstance.initial(workflow, runId)),
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : failWith(cause))),
          Effect.flatMap(jsonOf),
          Effect.map((value): Produced => (isVerdict && isScored(value) ? { value, score: value.score, blockers: value.blockers } : { value })),
        ),
      });
      return new Workflow.Complete({ exit: exitOf(name, outcome, schemaOf(activity, "errorSchema")) });
    });

  /** What a deferred that nothing completed yet waits for: a timer, a reviewer, or whoever sends it. */
  const waitFor = (deferred: DurableDeferred.Any) =>
    Effect.gen(function* () {
      const { name } = deferred;
      const durationMs = clocks.get(name);
      if (durationMs !== undefined) return { kind: "timer", name, durationMs } as const;
      const success = schemaOf(deferred, "successSchema");
      if (standsFor(success) === "review") return { kind: "review", name, ...(yield* ForReview) } as const;
      return { kind: "signal", name, accepts: success && acceptedBy(success) } as const;
    });

  const deferredResult = (deferred: DurableDeferred.Any) =>
    Effect.gen(function* () {
      const { name } = deferred;
      const asked = yield* waitFor(deferred);
      const exitWith = (outcome: EntryOutcome) => Option.some(exitOf(name, outcome, schemaOf(deferred, "errorSchema")));
      const waitInside = yield* attempt.inside;
      // Given nothing, Effect has the Activity stop.
      if (waitInside && asked.kind === "timer") return Option.flatMap(yield* waitInside(asked), exitWith);
      // Whichever completed it first: the run itself, or a signal from outside.
      const before = yield* attempt.recall({ name: yield* resultName(name), kind: "step" }, { name, kind: asked.kind });
      if (Option.isSome(before)) return exitWith(before.value);
      // A race looks for a result from before; only its own branches can give it one now.
      if (name.startsWith("raceAll/")) return Option.none();
      const fromInside = awaited.get(name) ?? (yield* Deferred.make<EntryOutcome>());
      if (!awaited.has(name)) {
        awaited.set(name, fromInside);
        yield* attempt.claim(name);
      }
      // Interruptible, or a compensation that waits here could not be put down.
      return exitWith(yield* Effect.interruptible(Effect.raceFirst(attempt.wait(asked), Deferred.await(fromInside))));
    });

  /** The child runs that were asked for, by their names, each with whose run it is. Asked for once more, one is the same run. */
  const childNames = new Map<string, string>();
  /** How each ended, by its execution id. */
  const children = new Map<string, Ended>();

  const made = WorkflowEngine.makeUnsafe({
    register: () => unsupported("Registering a workflow inside a run"),
    execute: (_workflow, { executionId }) =>
      Effect.suspend(() => {
        const child = children.get(executionId);
        const answer = child && asAnswered(child);
        return Workflow.isResult(answer) ? Effect.succeed(answer) : unsupported("Executing a workflow without waiting for it");
      }),
    poll: () => unsupported("Polling another run"),
    interrupt: () => unsupported("Interrupting a workflow"),
    interruptUnsafe: () => unsupported("Interrupting a workflow"),
    resume: () => unsupported("Resuming a workflow"),
    activityExecute,
    scheduleClock: (_workflow, { clock }) =>
      Effect.sync(() => {
        clocks.set(clock.deferred.name, Duration.toMillis(clock.duration));
      }),
    deferredResult,
    deferredDone: ({ executionId, deferredName, exit }) => {
      if (executionId !== runId) return unsupported("Completing another run's deferred");
      return Effect.gen(function* () {
        const outcome = yield* Effect.match(Exit.isSuccess(exit) ? jsonOf(exit.value) : failWith(exit.cause), {
          onSuccess: outcomeOf,
          onFailure: (error): EntryOutcome => ({ ok: false, error: describeFailure(Cause.fail(error)) }),
        });
        yield* attempt.record(yield* resultName(deferredName), outcome);
        const waiting = awaited.get(deferredName);
        if (waiting) yield* Deferred.succeed(waiting, outcome);
      });
    },
  });

  return WorkflowEngine.WorkflowEngine.of({
    ...made,
    activityExecute: (activity, tries) => made.activityExecute(activity, tries).pipe(named(activity.name)),
    deferredResult: (deferred) => made.deferredResult(deferred).pipe(named(deferred.name)),
    // The child is a run of a factory. It is waited for here, where the types of its schemas are known.
    execute: (child, options) =>
      Effect.gen(function* () {
        const { executionId, payload, discard } = options;
        if (discard === true) return yield* attempt.mistake(`${child._tag}.execute with discard is not available here: a run that goes on by itself is started from a step`);
        const key = child.idempotencyKey(payload);
        const byKey = `${child._tag}/${key}`;
        const name = isEntryName(yield* attempt.nameHere(byKey)) && !isNote(byKey) ? byKey : `${child._tag}/${executionId}`;
        const as = { ...Context.get(child.annotations, RunAs), ...(yield* RunAs) };
        const input = yield* Effect.orDie(writtenAs(child.payloadSchema, payload));
        const whose = JSON.stringify([as.factoryId, as.armId, as.title, as.parentClosePolicy, as.workspaceId]);
        const waitInside = yield* attempt.inside;
        const nameHere = yield* attempt.nameHere(name);
        const before = childNames.get(nameHere);
        if (before === undefined && !waitInside) yield* attempt.claim(name);
        if (before !== undefined && before !== whose) {
          return yield* attempt.mistake(`${child._tag} is executed twice with the idempotency key "${key}", but not with the same RunAs. They are one run, so the second would be given what the first made: have the key say what differs`);
        }
        childNames.set(nameHere, whose);
        const wait = { ...as, kind: "child", name, factoryId: as.factoryId ?? child._tag, title: as.title ?? (key || child._tag), input } as const;
        const ended = waitInside ? yield* waitInside(wait) : Option.some(yield* attempt.wait(wait));
        if (Option.isNone(ended)) {
          // Effect has the Activity stop, once every child that it asks for side by side with this one is under way.
          children.set(executionId, new Workflow.Suspended({}));
          return yield* made.execute(child, options);
        }
        const outcome = ended.value;
        const exit = outcome.ok
          ? Exit.succeed(yield* Effect.orDie(readFrom(child.successSchema, outcome.value, name)))
          : yield* Option.match(foreseen(outcome.error, name, child.errorSchema), {
              onNone: () => Effect.succeed(Exit.die(failedAt(name, outcome.error))),
              onSome: (failure) => Effect.map(Effect.orDie(readFrom(child.errorSchema, failure, name)), Exit.fail),
            });
        children.set(executionId, new Workflow.Complete({ exit }));
        return yield* made.execute(child, options);
      }),
  });
};
