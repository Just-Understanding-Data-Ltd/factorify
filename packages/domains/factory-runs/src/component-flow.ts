/**
 * How the components of the work did in some time: the activities that a run scheduled, and the spans of its steps and
 * of the parts that a step told of. A component is found by what its record calls it, so a new kind needs no list here.
 * These are the rules alone: run-components.ts reads the tables for them.
 */
import { Schema } from "effect";
import { SpreadSchema, spreadOf } from "./run-flow";

const HOUR_MS = 3_600_000;

export const ComponentSchema = Schema.Struct({
  /** What its record calls it: the kind of a span, such as "render", or of an activity, such as "attempt". */
  kind: Schema.String,
  /** Where it was recorded: a span of a step or of a part of one, or an activity that a run scheduled. */
  source: Schema.Literals(["span", "activity"]),
  /** "step" for a part that a step told of, whose time lies inside the time of that step. "run" for all else. */
  within: Schema.Literals(["run", "step"]),
  /** The program or the provider that did it. Null when nobody said. */
  program: Schema.NullOr(Schema.String),
  /** The model that did it. Null when nobody said. */
  model: Schema.NullOr(Schema.String),
  /** How many ended in the time. One that kept work answered is not among them: that is `cacheHits`. */
  ended: Schema.Finite,
  /** `ended` for each hour of the time that has gone by; null for a time that has yet to begin. */
  endedPerHour: Schema.NullOr(Schema.Finite),
  /** How many were answered by what was kept of earlier work, so that nothing was done. */
  cacheHits: Schema.Finite,
  /** How many of `ended` failed or ran out of time. */
  failed: Schema.Finite,
  /** How many of `ended` said that they were a second or a later try. */
  retries: Schema.Finite,
  /** How long one took. Null when none was measured. */
  took: Schema.NullOr(SpreadSchema),
  /** How long one waited before it began. Null when none said: never 0 for that. */
  waited: Schema.NullOr(SpreadSchema),
  /** The time of all of them together. Null as `took` is. */
  totalMs: Schema.NullOr(Schema.Finite),
  /** Those in `failed` by their cause, the most frequent first. At most 10 causes. Null is a failure that named none. */
  failures: Schema.Array(Schema.Struct({ cause: Schema.NullOr(Schema.String), count: Schema.Finite })),
});
export type Component = typeof ComponentSchema.Type;

/** One activity or span that ended. */
export interface Execution {
  readonly factoryId: string;
  readonly source: Component["source"];
  readonly within: Component["within"];
  readonly kind: string;
  readonly program: string | null;
  readonly model: string | null;
  readonly failed: boolean;
  readonly cached: boolean;
  readonly retried: boolean;
  /** Null when nobody measured it. */
  readonly durationMs: number | null;
  readonly waitedMs: number | null;
  readonly cause: string | null;
}

/** No more causes than this are told of a component: the rest are rare, and their failures are still in `failed`. */
const MOST_CAUSES = 10;

const measured = (values: ReadonlyArray<number | null>): ReadonlyArray<number> => values.flatMap((value) => (value === null ? [] : [value]));

const failuresOf = (failed: ReadonlyArray<Execution>): Component["failures"] => {
  const counts = new Map<string | null, number>();
  for (const { cause } of failed) counts.set(cause, (counts.get(cause) ?? 0) + 1);
  return [...counts]
    .map(([cause, count]) => ({ cause, count }))
    .sort((a, b) => b.count - a.count || (a.cause ?? "").localeCompare(b.cause ?? ""))
    .slice(0, MOST_CAUSES);
};

/** The figures of these executions by component, the one that took the most time of all first. So much of their time has gone by. */
export const componentsOf = (executions: ReadonlyArray<Execution>, elapsedMs: number): ReadonlyArray<Component> => {
  const groups = new Map<string, Array<Execution>>();
  for (const execution of executions) {
    const key = JSON.stringify([execution.source, execution.within, execution.kind, execution.program, execution.model]);
    groups.set(key, [...(groups.get(key) ?? []), execution]);
  }
  return [...groups.values()]
    .flatMap((group) => {
      const [first] = group;
      if (first === undefined) return [];
      const done = group.filter(({ cached }) => !cached);
      const failed = done.filter((each) => each.failed);
      const durations = measured(done.map(({ durationMs }) => durationMs));
      return [
        {
          kind: first.kind,
          source: first.source,
          within: first.within,
          program: first.program,
          model: first.model,
          ended: done.length,
          endedPerHour: elapsedMs > 0 ? done.length / (elapsedMs / HOUR_MS) : null,
          cacheHits: group.length - done.length,
          failed: failed.length,
          retries: done.filter(({ retried }) => retried).length,
          took: spreadOf(durations),
          waited: spreadOf(measured(done.map(({ waitedMs }) => waitedMs))),
          totalMs: durations.length === 0 ? null : durations.reduce((total, each) => total + each, 0),
          failures: failuresOf(failed),
        },
      ];
    })
    .sort((a, b) => (b.totalMs ?? -1) - (a.totalMs ?? -1) || `${a.kind} ${a.program ?? ""} ${a.model ?? ""}`.localeCompare(`${b.kind} ${b.program ?? ""} ${b.model ?? ""}`));
};
