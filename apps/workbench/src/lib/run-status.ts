export const RUN_WAITING_FOR_HUMAN = "waiting-human-review";

/** The statuses whose own name does not say to a person what it means. */
const CALLED: Readonly<Record<string, string>> = {
  [RUN_WAITING_FOR_HUMAN]: "waiting for review",
  sleeping: "waiting",
  terminated: "stopped",
};

/** A status in words. */
export const statusWords = (status: string): string => CALLED[status] ?? status.replace(/[_-]/g, " ");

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

/**
 * The step a run is at, or null for one that has not started. Runs made before workflows were code
 * say "queued" there.
 */
export const currentStep = ({ current_stage: step }: { readonly current_stage: string }): string | null =>
  step === "" || step === "queued" ? null : step;

interface Progress {
  readonly current_stage: string;
  /** How many steps it has begun, and how many the last run of its factory took that passed. */
  readonly step_count?: number;
  readonly usual_step_count?: number | null;
}

/** The step a run is at, with its place among as many as such a run usually takes. */
export const stepWords = (run: Progress): string | null => {
  const step = currentStep(run);
  const { step_count: place = 0, usual_step_count: usual = null } = run;
  if (step === null || place === 0) return step;
  return `Step ${place}${usual !== null && place <= usual ? ` of ${usual}` : ""}: ${step}`;
};

interface Worked {
  /** In the attempts that are over. */
  readonly worked_ms?: number | null;
  /** Since when a worker has the run now. */
  readonly working_since?: string | null;
}

/** How long a run was worked on until `now`, its waits left out. Null when nobody has begun, or nobody knows any more. */
export const workedMs = ({ worked_ms: before = null, working_since: since = null }: Worked, now: number): number | null =>
  before === null && since === null ? null : (before ?? 0) + (since === null ? 0 : Math.max(0, now - Date.parse(since)));

/** A step's state from its span. The control plane writes "ok" and "error"; older spans hold run words. */
export const spanStatus = (status: string): "completed" | "failed" | "running" =>
  status === "ok" || status === "passed" ? "completed" : status === "error" || status === "failed" ? "failed" : "running";

/** How long a run took, or has taken so far. */
export const runDurationMs = ({ created_at: made, updated_at: updated }: { readonly created_at: string; readonly updated_at: string }): number =>
  Math.max(0, Date.parse(updated) - Date.parse(made));
