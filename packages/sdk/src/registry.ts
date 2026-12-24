/** The workflows that a worker carries out, each with its layer built. */
import { Deferred, type Duration, Effect, Exit, Schedule, Schema, Scope } from "effect";
import { type BuildSite, buildSite, built, differencesOf, type LayerFailed } from "./effect-definition";
import { workflowKey, type WorkflowRef } from "./protocol";
import type { AnyWorkflow } from "./workflow";

/** The list of workflows cannot be used, because two of them would answer to the same run. */
export class DuplicateWorkflow extends Schema.TaggedError<DuplicateWorkflow>()("DuplicateWorkflow", {
  message: Schema.String,
}) {}

export interface WorkflowRegistry {
  /** `name@version` of each that can be carried out now. */
  readonly keys: () => ReadonlyArray<string>;
  /** Why each of the others cannot be: its layer could not be built, or is not built yet. It is tried again until it can. */
  readonly unready: () => Readonly<Record<string, string>>;
  readonly find: (ref: WorkflowRef) => AnyWorkflow | undefined;
  /**
   * Build these, do `before`, and put them in the place of those of the same name and version. When one of these fails, all stays as it was.
   * A run that is under way goes on with what it was started with, and the layer of that is closed after the last such run.
   */
  readonly renew: <A, E, R>(workflows: Iterable<AnyWorkflow>, before: Effect.Effect<A, E, R>) => Effect.Effect<A, E | DuplicateWorkflow | LayerFailed, R>;
}

const keyed = (workflows: Iterable<AnyWorkflow>): Effect.Effect<ReadonlyMap<string, AnyWorkflow>, DuplicateWorkflow> =>
  Effect.gen(function* () {
    const byKey = new Map<string, AnyWorkflow>();
    for (const workflow of workflows) {
      const key = workflowKey(workflow);
      const other = byKey.get(key);
      // Two factories may share one workflow.
      const differ = other === undefined ? [] : differencesOf(other, workflow);
      if (differ.includes("definition")) return yield* new DuplicateWorkflow({ message: `Two workflows are ${key}. Rename one, or raise its version` });
      if (differ.length > 0) return yield* new DuplicateWorkflow({ message: `Two factories share ${key}, but not its ${differ.join(" and ")}. Give both the same one, or give one a workflow of its own` });
      byKey.set(key, other ?? workflow);
    }
    return byKey;
  });

interface Ready {
  readonly workflow: AnyWorkflow;
  /** Its layer stays open until this is closed and no run uses it any more. */
  readonly hold: Scope.Closeable;
}

/** Build the layer of a workflow, for as long as the answer's `hold` is open. */
const prepare = (workflow: AnyWorkflow, site: BuildSite): Effect.Effect<Ready, LayerFailed> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const hold = yield* Scope.fork(site.scope);
      const ready = yield* restore(built(workflow, site)).pipe(
        Scope.provide(hold),
        Effect.onError(() => Scope.close(hold, Exit.void)),
      );
      return { workflow: ready, hold };
    }),
  );

/** How long the others are waited for before those that are ready are used. */
const PATIENCE = "10 seconds";
/** When a layer that could not be built is tried again. What was in its way may be gone by then: a service that was down, a file that was missing. */
const AGAIN = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("5 minutes")]);

/** Has the layers of these workflows built, side by side, and keeps them open as long as its scope. */
export const workflowRegistry = (
  given: Iterable<AnyWorkflow>,
  { patience = PATIENCE, again = AGAIN }: { readonly patience?: Duration.Input; readonly again?: Schedule.Schedule<Duration.Duration> } = {},
): Effect.Effect<WorkflowRegistry, DuplicateWorkflow, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const wanted = new Map(yield* keyed(given));
    const ready = new Map<string, Ready>();
    const unready = new Map([...wanted.keys()].map((key) => [key, "Its layer is still being built"]));
    const site = yield* buildSite;

    /** Changed code may have taken its place while its layer was being built. */
    const isWanted = (key: string, workflow: AnyWorkflow) => wanted.get(key) === workflow;
    const use = (key: string, next: Ready) =>
      Effect.suspend(() => {
        const last = ready.get(key);
        ready.set(key, next);
        unready.delete(key);
        return last === undefined ? Effect.void : Scope.close(last.hold, Exit.void);
      });

    const open = (key: string, workflow: AnyWorkflow, tried: Deferred.Deferred<void>) =>
      prepare(workflow, site).pipe(
        Effect.tapError(({ message }) =>
          Effect.suspend(() => {
            if (!isWanted(key, workflow) || unready.get(key) === message) return Effect.void;
            unready.set(key, message);
            return Effect.logError(`${message}. This worker takes no runs of it until it can be built, which is tried again from time to time`);
          }),
        ),
        Effect.tapError(() => Deferred.succeed(tried, undefined)),
        Effect.retry({ schedule: again, while: () => isWanted(key, workflow) }),
        Effect.flatMap((next) => (isWanted(key, workflow) ? use(key, next) : Scope.close(next.hold, Exit.void))),
        Effect.ignore,
        Effect.andThen(Deferred.succeed(tried, undefined)),
      );
    const first = yield* Effect.forEach(wanted, ([key, workflow]) => Effect.tap(Deferred.make<void>(), (tried) => Effect.forkScoped(open(key, workflow, tried))));
    yield* Effect.timeoutOption(Effect.forEach(first, Deferred.await, { concurrency: "unbounded", discard: true }), patience);

    return {
      keys: () => [...ready.keys()],
      unready: () => Object.fromEntries(unready),
      find: (ref) => ready.get(workflowKey(ref))?.workflow,
      renew: (changed, before) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const changes = yield* keyed(changed);
            // A site of its own, so that nothing of the code from before is found in it.
            const all = yield* Scope.fork(scope);
            return yield* Effect.gen(function* () {
              const place = yield* Scope.provide(buildSite, all);
              const prepared = yield* restore(Effect.forEach(changes, ([key, workflow]) => Effect.map(prepare(workflow, place), (next) => ({ key, workflow, next })), { concurrency: "unbounded" }));
              const answer = yield* restore(before);
              for (const { key, workflow, next } of prepared) {
                wanted.set(key, workflow);
                yield* use(key, next);
              }
              return answer;
            }).pipe(Effect.onError(() => Scope.close(all, Exit.void)));
          }),
        ),
    };
  });
