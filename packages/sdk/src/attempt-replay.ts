/**
 * Deterministic replay coordinator for one workflow attempt.
 *
 * Keeps finished entries in finish-order so races replay identically, tracks unasked
 * positions to detect divergence (`insteadOf`), and tracks signals that were awaited
 * versus given up.
 */
import { Deferred, Effect, Latch, Option } from "effect";
import { type EntryError, type EntryKind, type EntryOutcome, isNote, type OpenRun } from "./protocol";

export interface KeptEntry {
  readonly position: number;
  readonly kind: EntryKind;
  readonly outcome: EntryOutcome;
}

export interface ReplayCoordinatorOptions {
  readonly finished: OpenRun["finished"];
  readonly stirred: Latch.Latch;
  readonly mistake: (message: string) => Effect.Effect<never>;
  readonly onResetQuiet: () => void;
}

export const makeReplayCoordinator = Effect.fnUntraced(function* (opts: ReplayCoordinatorOptions) {
  const { finished, stirred, mistake, onResetQuiet } = opts;
  const kept = new Map<string, KeptEntry>(
    finished.map(({ name, kind, outcome }, position) => [name, { position, kind, outcome }]),
  );
  // The workflow never asks for a step's notes.
  const unasked = new Set<number>(finished.flatMap(({ name }, position) => (isNote(name) ? [] : [position])));
  const held = new Map<number, Deferred.Deferred<void>>();
  const signals = new Set<string>(finished.flatMap(({ name, kind }) => (kind === "signal" ? [name] : [])));
  const given = new Set<number>();
  const caughtUp = yield* Latch.make(unasked.size === 0);

  const state = {
    mayLeaveOut: false,
    replaying: unasked.size > 0,
  };

  const keep = (name: string, kind: EntryKind, outcome: EntryOutcome): void => {
    if (!kept.has(name)) kept.set(name, { position: kept.size, kind, outcome });
  };

  const give = ({ position, outcome }: Pick<KeptEntry, "position" | "outcome">): Option.Option<EntryOutcome> => {
    given.add(position);
    return Option.some(outcome);
  };

  const leftOut = (): { readonly insteadOf?: string } => {
    const [earliest] = unasked;
    const entry = earliest === undefined || state.mayLeaveOut ? undefined : finished[earliest];
    return entry ? { insteadOf: entry.name } : {};
  };

  const nextHeld = (idle: boolean): number | undefined => {
    const [earliest] = unasked;
    if (earliest !== undefined && held.has(earliest)) return earliest;
    return idle && held.size > 0 ? Math.min(...held.keys()) : undefined;
  };

  const answerHeld = (position: number): Effect.Effect<void> =>
    Effect.suspend(() => {
      const turn = held.get(position);
      held.delete(position);
      unasked.delete(position);
      onResetQuiet();
      return turn === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(turn, undefined));
    });

  const pauseForReplay = (): void => {
    if (unasked.size === 0) return;
    state.replaying = true;
    caughtUp.closeUnsafe();
    stirred.openUnsafe();
  };

  const tryCatchUp = (idle: boolean): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      if (!state.replaying || held.size > 0 || (!idle && unasked.size > 0)) return Effect.succeed(false);
      state.replaying = false;
      return Effect.as(caughtUp.open, true);
    });

  const recall = (...asked: ReadonlyArray<{ readonly name: string; readonly kind: EntryKind }>): Effect.Effect<Option.Option<EntryOutcome>> =>
    Effect.gen(function* () {
      for (const { name, kind } of asked) {
        const was = kept.get(name)?.kind ?? kind;
        if (was !== kind) {
          return yield* mistake(`"${name}" is kept as "${was}" in this run, and the workflow asks for it as "${kind}". Raise its version for a change like this`);
        }
      }
      const [entry, ...others] = asked.flatMap(({ name }) => kept.get(name) ?? []).sort((a, b) => a.position - b.position);
      if (entry === undefined) return Option.none();
      if (others.length > 0 || asked.some(({ name }) => name.startsWith("raceAll/"))) state.mayLeaveOut = true;
      const { position } = entry;
      if (!unasked.has(position)) return give(entry);
      const turn = held.get(position) ?? (yield* Deferred.make<void>());
      held.set(position, turn);
      stirred.openUnsafe();
      yield* Effect.interruptible(Deferred.await(turn)).pipe(
        Effect.onInterrupt(() => {
          held.delete(position);
          unasked.delete(position);
          stirred.openUnsafe();
          return Deferred.succeed(turn, undefined);
        }),
      );
      return give(entry);
    });

  const lastAnsweredName = (): string | undefined =>
    [...kept].filter(([name, { position }]) => !isNote(name) && !unasked.has(position)).at(-1)?.[0];

  const signalsGivenUp = (): ReadonlyArray<string> =>
    [...signals].filter((name) => !given.has(kept.get(name)?.position ?? -1));

  const traced = (error: EntryError): EntryError => {
    if (error.step !== undefined || error.failure === undefined) return error;
    const failure = JSON.stringify(error.failure);
    const from = [...kept].filter(([, { outcome }]) => !outcome.ok && JSON.stringify(outcome.error.failure) === failure).at(-1);
    return from === undefined ? error : { ...error, step: from[0] };
  };

  return {
    kept,
    keep,
    give,
    leftOut,
    nextHeld,
    answerHeld,
    pauseForReplay,
    tryCatchUp,
    awaitCaughtUp: Effect.interruptible(caughtUp.await),
    recall,
    markMayLeaveOut: () => { state.mayLeaveOut = true; },
    addSignal: (name: string) => { signals.add(name); },
    hasHeld: () => held.size > 0,
    lastAnsweredName,
    signalsGivenUp,
    traced,
  };
});

export type ReplayCoordinator = Effect.Success<ReturnType<typeof makeReplayCoordinator>>;
