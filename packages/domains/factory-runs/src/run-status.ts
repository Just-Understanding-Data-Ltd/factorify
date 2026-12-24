/** What may be said of a run in a word: its status, its priority and its input. */
import { Schema } from "effect";

/** A run that waits for a person is `waiting-human-review`. */
export const RUN_STATUSES = [
  "queued",
  "running",
  "waiting-human-review",
  "sleeping",
  "paused",
  "passed",
  "failed",
  "rejected",
  "cancelled",
  "terminated",
  "timed_out",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const isRunStatus = Schema.is(Schema.Literals(RUN_STATUSES));

export const TERMINAL_RUN_STATUSES = [
  "passed",
  "failed",
  "rejected",
  "cancelled",
  "terminated",
  "timed_out",
] as const satisfies ReadonlyArray<RunStatus>;
export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number];

export const isTerminalRunStatus = Schema.is(Schema.Literals(TERMINAL_RUN_STATUSES));

/** Every status that is not terminal: a run in one of these is still open. */
export const OPEN_RUN_STATUSES: ReadonlyArray<RunStatus> = RUN_STATUSES.filter((status) => !isTerminalRunStatus(status));

/** Whether the work of a run is there to be judged or compared: it waits for a person, or is over. */
export const isMade = ({ status }: { readonly status: string }): boolean => isTerminalRunStatus(status) || status === "waiting-human-review";

/** A run in one of these ended with nothing to show, so its input may be run again. */
export const UNSUCCESSFUL_RUN_STATUSES = ["failed", "cancelled", "terminated", "timed_out"] as const satisfies ReadonlyArray<TerminalRunStatus>;

/** The events that a run may have closed with, by its status. */
export const CLOSING_EVENTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  passed: ["run_passed"],
  failed: ["run_failed", "run_dead_lettered"],
  rejected: ["run_rejected"],
  cancelled: ["run_cancelled"],
  terminated: ["run_terminated"],
  timed_out: ["run_timed_out"],
} satisfies Readonly<Record<TerminalRunStatus, ReadonlyArray<string>>>;

export const RunPrioritySchema = Schema.Literals(["high", "normal", "low"]);
export type RunPriority = typeof RunPrioritySchema.Type;

/** The input of a new run, for whoever pushes one or saves what starts them. */
export const RunPayloadJsonSchema = Schema.String.annotate({
  description: "The run's input: a JSON object, as text. Send a long id as text too: a whole number above 9007199254740991 loses its last digits.",
});
