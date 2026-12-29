/**
 * What a claim asks of a worker. The claim follows these rules, and the diagnosis of a run that is not
 * moving gives them as its reasons, so the two cannot come to say different things.
 */
import type { FactorifyConfig } from "@factorify/config";
import type { WorkerClaimProfile } from "@domains/hosts";
import { type QueueRules, queueSpendLeft, spentToday } from "@domains/queues";
import { type RunBudget, runBudget } from "@domains/factory-runs";
import { type Counted, unpricedProviders } from "@domains/spend";
import { type ControlPlaneSqlite, utcDayStart } from "@factorify/runtime";
import type { RunSpendLimit } from "@factorify/sdk/protocol";
import { queueRules } from "./queue-limit";

/** What the operator's settings say about how much may run, and be spent, at once. */
export interface ClaimLimits {
  readonly dailySpendCapMillicents: number | null;
  /** What one run may spend in all, when that is enforced. */
  readonly perRunCapMillicents?: number | null;
  readonly queueRules: QueueRules;
}

export const claimLimits = (config: FactorifyConfig): ClaimLimits => ({
  dailySpendCapMillicents: config.spend.enforced ? config.spend.dailyUtcMaxMillicents : null,
  perRunCapMillicents: config.spend.enforced ? config.spend.perRunMaxMillicents : null,
  queueRules: queueRules(config),
});

/**
 * What the caps that are on mean for a run at `at`: its own, the day's, its queue's and those of its workspace's budget.
 * What other runs are buying at the moment is not counted yet, so runs that go on together can still pass a cap of the
 * day or of the month by that much.
 */
export const runSpendCaps = (
  db: ControlPlaneSqlite,
  run: {
    readonly runId: string;
    readonly queue_id: string;
    readonly cost_millicents: number;
    readonly root_run_id: string | null;
    readonly workspace_id: string | null;
  },
  config: FactorifyConfig,
  at: string,
): { readonly spendLimit: RunSpendLimit | undefined; readonly unpriced: ReadonlyArray<string>; readonly budgetSpent: RunBudget["spent"] } => {
  const { runId, queue_id: queueId, cost_millicents: spent } = run;
  const budget = runBudget(db, { ...run, id: runId }, at);
  const { dailySpendCapMillicents: daily, perRunCapMillicents: perRun = null } = claimLimits(config);
  const since = utcDayStart(new Date(at));
  const ofQueue = queueSpendLeft(db, queueId, since);
  const today = (cap: "daily" | "queue", left: number): RunSpendLimit => ({ cap, millicents: spent + Math.max(0, left) });
  const caps: ReadonlyArray<{ readonly limit: RunSpendLimit; readonly counts: Counted }> = [
    ...(perRun === null ? [] : [{ limit: { cap: "per-run" as const, millicents: perRun }, counts: { runId } }]),
    ...(daily === null ? [] : [{ limit: today("daily", daily - spentToday(db, { dayStartIso: since, perRunCapMillicents: null })), counts: { since } }]),
    ...(ofQueue === undefined ? [] : [{ limit: today("queue", ofQueue), counts: { since, queueId } }]),
    // A budget cannot be kept either with a provider that names no price for what this run bought.
    ...budget.limits.map((limit) => ({ limit, counts: { runId } })),
  ];
  return {
    /** The one that leaves the run the least. */
    spendLimit: caps.reduce<RunSpendLimit | undefined>((least, { limit }) => (least === undefined || limit.millicents < least.millicents ? limit : least), undefined),
    /** Whom a key has paid within what one of them counts, without hearing how much. It cannot be kept with them. */
    unpriced: [...new Set(caps.flatMap(({ counts }) => unpricedProviders(db, counts)))],
    /** A cap of its workspace's budget that is used up, so that it starts no further step. */
    budgetSpent: budget.spent,
  };
};

/** A queued run, as far as a claim looks at it. */
export interface QueuedRun {
  readonly id: string;
  readonly queueId: string;
  readonly stage: string;
  readonly attempts: number;
  /** The workflow it carries out, as `name@version`. */
  readonly workflow: string;
  /** What its next step needs, when it was put down for a worker that has it. */
  readonly needs: ReadonlyArray<string>;
  /** The worker processes with the code from before a change, when it is to show that the change holds. */
  readonly keptFrom: ReadonlyArray<string>;
}

/** Why a worker is given no run at all: it must be online, and hold fewer than it registered for (INV-DISPATCH-007). */
export type WorkerStop =
  | { readonly reason: "unknown" | "offline" | "draining" }
  | { readonly reason: "full"; readonly holds: number; readonly atMost: number };

export const workerStop = (worker: WorkerClaimProfile | undefined): WorkerStop | undefined => {
  if (worker === undefined) return { reason: "unknown" };
  if (worker.status !== "online") return { reason: worker.status };
  const { runningLeases: holds, maxConcurrency: atMost } = worker;
  return holds >= atMost ? { reason: "full", holds, atMost } : undefined;
};

/** What a worker lacks for a run, however idle it is (INV-DISPATCH-006), or that it has older code than the run is to try (INV-WF-134). */
export type WorkerLack = { readonly reason: "workflow" | "old_code" } | { readonly reason: "capabilities"; readonly missing: ReadonlyArray<string> };

export const workerLack = (
  { workflows, capabilities, instanceId }: Pick<WorkerClaimProfile, "workflows" | "capabilities" | "instanceId">,
  { workflow, needs, keptFrom }: Pick<QueuedRun, "workflow" | "needs" | "keptFrom">,
): WorkerLack | undefined => {
  if (!workflows.includes(workflow)) return { reason: "workflow" };
  if (instanceId !== null && keptFrom.includes(instanceId)) return { reason: "old_code" };
  const missing = needs.filter((need) => !capabilities.includes(need));
  return missing.length > 0 ? { reason: "capabilities", missing } : undefined;
};
