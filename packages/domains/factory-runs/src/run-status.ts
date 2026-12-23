/** What may be said of a run in a word: its status, its priority, its input, and what becomes of it when its parent closes. */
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

/**
 * What a child run does when its parent reaches a terminal status (INV-DUR-026): `terminate` ends
 * it terminated, `request_cancel` cancels it as an operator's cancel would (INV-DUR-007), and
 * `abandon` leaves it, and everything below it, running.
 */
export const PARENT_CLOSE_POLICIES = ["terminate", "request_cancel", "abandon"] as const;
export type ParentClosePolicy = (typeof PARENT_CLOSE_POLICIES)[number];
