/** Runs a workflow for one attempt: from the top, up to its end or to where the run must be put down. */
import { Cause, Duration, Effect, Exit, Fiber, identity, Schema, Scope } from "effect";
import { DurableClock, Workflow as EffectWorkflow, WorkflowEngine } from "effect/workflow";
import { readSettings } from "./arm-settings";
import { makeAttempt, type Stop } from "./attempt";
import { type BuildSite, buildSite, built, type LayerFailed } from "./effect-definition";
import { makeWorkflowEngine } from "./effect-workflow";
import { describeFailure, failedAt, type StepFailed } from "./failure";
import { JournalError, type RunJournal, type StepHost } from "./journal";
import { ArtifactSchema, type EntryOutcome, type OpenRun, workflowKey, type WorkflowRef } from "./protocol";
import { RunContext, type RunInfo, type Shown, WorkflowRun } from "./runtime";
import { type AnyWorkflow, callWorkflow } from "./workflow";

export type AttemptEnd =
  | { readonly end: "finished"; readonly status: string }
  | { readonly end: "released"; readonly reason: "waiting" | "elsewhere" | "retry"; readonly status: string }
  | { readonly end: "cancelled" };

export { type BuildSite, buildSite, built, type LayerFailed };

interface Machine {
  readonly journal: RunJournal;
  readonly host: StepHost;
  readonly shown?: Shown;
}

const isArtifact = Schema.is(ArtifactSchema);

/** How the workflow ended by itself, and what it had stopped waiting for by then. */
interface Ended {
  readonly outcome: EntryOutcome;
  readonly signalsGivenUp: ReadonlyArray<string>;
}

const valueOf = (step: string, outcome: EntryOutcome): Effect.Effect<Schema.Json, StepFailed> =>
  outcome.ok ? Effect.succeed(outcome.value) : failedAt(step, outcome.error);

/** Call the workflow, and answer once it ended or can go no further. By then everything it started has stopped. */
const callOnce = (workflow: AnyWorkflow, open: OpenRun, machine: Machine): Effect.Effect<Ended | Stop, JournalError> => {
  const { runId } = machine.journal;
  const { shown = identity } = machine;
  const info: RunInfo = { runId, title: open.title, arm: open.arm, armId: open.armId, rubric: open.rubric, passMark: open.passMark };
  const definition = workflow.effect?.definition ?? EffectWorkflow.make(workflow.name, { payload: {}, idempotencyKey: () => runId });
  return Effect.acquireUseRelease(
    Effect.sync(() => ({
      // Everything in it is told to stop at the same time.
      scope: Scope.makeUnsafe("parallel"),
      instance: WorkflowEngine.WorkflowInstance.initial(definition, runId),
    })),
    ({ scope, instance }) =>
      Effect.gen(function* () {
        const attempt = yield* makeAttempt(machine, { ...open, arm: shown(open.arm) }, scope);
        const call = callWorkflow(workflow, open.input, info, shown).pipe(
          Effect.provideService(WorkflowRun, {
            info,
            mistaken: attempt.mistaken,
            step: (step) =>
              Effect.andThen(attempt.claim(step.name), attempt.step(step)).pipe(Effect.flatMap((outcome) => valueOf(step.name, outcome))),
            wait: (wait) =>
              Effect.andThen(attempt.claim(wait.name), attempt.wait(wait)).pipe(Effect.flatMap((outcome) => valueOf(wait.name, outcome))),
          }),
          Effect.provideService(RunContext, {
            ...info,
            arm: shown(info.arm),
            // They were checked before the code began, so another misfit is a mistake: these are not the settings that the factory has.
            settings: (settings) => Effect.orDie(Effect.map(readSettings(settings, workflowKey(workflow), info), shown)),
          }),
          Effect.provideService(WorkflowEngine.WorkflowInstance, instance),
          Effect.provideService(WorkflowEngine.WorkflowEngine, makeWorkflowEngine(attempt, info)),
          // Every DurableClock is a timer: a run does not keep its worker while it sleeps.
          Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero),
          Effect.withSupervisor(attempt.fibers),
          Effect.catchCause((cause) => Effect.succeed<EntryOutcome>({ ok: false, error: describeFailure(cause) })),
        );
        const running = yield* Effect.forkIn(call, scope);
        const ended = Effect.map(Fiber.join(running), (outcome): Ended => ({ outcome, signalsGivenUp: attempt.signalsGivenUp() }));
        return yield* Effect.raceFirst(ended, attempt.stopped);
      }),
    ({ scope, instance }) =>
      Effect.suspend(() => {
        // Stopping is not failing: compensations are for a workflow that failed, and this one will go on.
        instance.abandoned = true;
        return Scope.close(scope, Exit.void);
      }),
  );
};

/**
 * Run one attempt of a workflow. Interrupting it stops the steps under way and writes nothing more.
 *
 * A step that is stopped because another branch failed, or won a race, keeps no outcome: its entry stays
 * started, and it would run again if the workflow asked for it again. Only what it cost is recorded. A step whose work was already done
 * when that happened is saved.
 */
export const runWorkflow = (workflow: AnyWorkflow, machine: Machine): Effect.Effect<AttemptEnd, JournalError> =>
  Effect.gen(function* () {
    const { journal } = machine;
    const open = yield* journal.open;
    if (workflowKey(open.workflow) !== workflowKey(workflow)) {
      return yield* new JournalError({
        reason: "refused",
        message: `The run is for ${workflowKey(open.workflow)}, not ${workflowKey(workflow)}`,
      });
    }
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        // A worker has built it already. Where nobody has, as in a test, its layer lives as long as the attempt.
        const ready = yield* built(workflow, yield* buildSite);
        return yield* callOnce(ready, open, machine);
      }).pipe(Effect.catchTag("LayerFailed", (failed) => Effect.succeed<Ended>({ outcome: { ok: false, error: describeFailure(Cause.fail(failed)) }, signalsGivenUp: [] }))),
    );
    if ("outcome" in result) {
      const { outcome, signalsGivenUp } = result;
      const artifact = outcome.ok && isArtifact(outcome.value) ? outcome.value : undefined;
      const { status } = yield* journal.finish({ outcome, artifact, ...(signalsGivenUp.length > 0 ? { signalsGivenUp } : {}) });
      return { end: "finished", status };
    }
    if (result.stop === "cancelled") return { end: "cancelled" };
    const { status } = yield* journal.leave(result.because);
    return { end: "released", reason: result.because.reason, status };
  });

/** The list of workflows cannot be used, because two of them would answer to the same run. */
class DuplicateWorkflow extends Schema.TaggedError<DuplicateWorkflow>()("DuplicateWorkflow", {
  message: Schema.String,
}) {}

export interface WorkflowRegistry {
  /** What a worker registers with: `name@version` of each. */
  readonly keys: ReadonlyArray<string>;
  readonly find: (ref: WorkflowRef) => AnyWorkflow | undefined;
  /** Put these in the place of those of the same name and version. A run that is under way goes on with what it was started with. */
  readonly renew: (workflows: Iterable<AnyWorkflow>) => Effect.Effect<void, DuplicateWorkflow>;
}

const keyed = (workflows: Iterable<AnyWorkflow>): Effect.Effect<Map<string, AnyWorkflow>, DuplicateWorkflow> =>
  Effect.gen(function* () {
    const byKey = new Map<string, AnyWorkflow>();
    for (const workflow of workflows) {
      const key = workflowKey(workflow);
      const other = byKey.get(key);
      // Two factories may share one workflow.
      if (other !== undefined && other !== workflow) {
        return yield* new DuplicateWorkflow({ message: `Two workflows are ${key}. Rename one, or raise its version` });
      }
      byKey.set(key, workflow);
    }
    return byKey;
  });

export const workflowRegistry = (workflows: Iterable<AnyWorkflow>): Effect.Effect<WorkflowRegistry, DuplicateWorkflow> =>
  Effect.map(keyed(workflows), (byKey) => ({
    keys: [...byKey.keys()],
    find: (ref) => byKey.get(workflowKey(ref)),
    renew: (renewed) => Effect.map(keyed(renewed), (found) => found.forEach((workflow, key) => byKey.set(key, workflow))),
  }));
