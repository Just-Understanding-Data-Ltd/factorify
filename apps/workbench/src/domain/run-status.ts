/**
 * The statuses the control plane writes to a factory run (factory_runs.status). A run waiting for
 * a human is `waiting-human-review`; `awaiting_approval` belongs to native jobs and credit
 * budgets, never to a factory run.
 */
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

export const RUN_WAITING_FOR_HUMAN = "waiting-human-review";

/** The Factory Floor's headline counts for the runs on screen. */
export const floorCounts = (runs: ReadonlyArray<{ readonly status: string }>) => {
  const count = (status: string) => runs.filter((run) => run.status === status).length;
  return {
    queued: count("queued"),
    running: count("running"),
    waiting: count(RUN_WAITING_FOR_HUMAN),
    shipped: count("passed"),
    failed: count("failed"),
  };
};

/** Statuses of a run that is over and did not pass. */
const ENDED_WITHOUT_PASSING: ReadonlySet<string> = new Set(["failed", "rejected", "cancelled", "terminated", "timed_out"]);

/**
 * The step a run is at, or null for one that has not started. Runs made before workflows were code
 * say "queued" there.
 */
export const currentStep = ({ current_stage: step }: { readonly current_stage: string }): string | null =>
  step === "" || step === "queued" ? null : step;

/** A step's state from its span. The control plane writes "ok" and "error"; older spans hold run words. */
export const spanStatus = (status: string): "completed" | "failed" | "running" =>
  status === "ok" || status === "passed" ? "completed" : status === "error" || status === "failed" ? "failed" : "running";

/** Whether the run is over, whatever came of it. */
export const isRunOver = (status: string): boolean => status === "passed" || ENDED_WITHOUT_PASSING.has(status);

/** How long a run took, or has taken so far. */
export const runDurationMs = ({ created_at: made, updated_at: updated }: { readonly created_at: string; readonly updated_at: string }): number =>
  Math.max(0, Date.parse(updated) - Date.parse(made));
