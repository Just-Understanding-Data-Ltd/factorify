/**
 * What a claim asks of a worker. The claim follows these rules, and the diagnosis of a run that is not
 * moving gives them as its reasons, so the two cannot come to say different things.
 */
import type { FactorifyConfig } from "@factorify/config";
import type { WorkerClaimProfile } from "@domains/hosts";
import { type QueueRules, queueSpendLeft, spentToday } from "@domains/queues";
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
 * The cap that leaves a run the least at `at`: its own, the day's or its queue's. What other runs are buying
 * at the moment is not counted yet, so runs that go on together can still pass a cap of the day by that much.
 */
export const runSpendLimit = (
  db: ControlPlaneSqlite,
  { queue_id, cost_millicents: spent }: { readonly queue_id: string; readonly cost_millicents: number },
  config: FactorifyConfig,
  at: string,
): RunSpendLimit | undefined => {
  const { dailySpendCapMillicents: daily, perRunCapMillicents: perRun = null } = claimLimits(config);
  const dayStartIso = utcDayStart(new Date(at));
  const ofQueue = queueSpendLeft(db, queue_id, dayStartIso);
  const today = (cap: "daily" | "queue", left: number): RunSpendLimit => ({ cap, millicents: spent + Math.max(0, left) });
  const limits: ReadonlyArray<RunSpendLimit> = [
    ...(perRun === null ? [] : [{ cap: "per-run" as const, millicents: perRun }]),
    ...(daily === null ? [] : [today("daily", daily - spentToday(db, { dayStartIso, perRunCapMillicents: null }))]),
    ...(ofQueue === undefined ? [] : [today("queue", ofQueue)]),
  ];
  return limits.reduce<RunSpendLimit | undefined>((least, limit) => (least === undefined || limit.millicents < least.millicents ? limit : least), undefined);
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

/** What a worker lacks for a run, however idle it is (INV-DISPATCH-006). */
export type WorkerLack = { readonly reason: "workflow" } | { readonly reason: "capabilities"; readonly missing: ReadonlyArray<string> };

export const workerLack = (
  { workflows, capabilities }: Pick<WorkerClaimProfile, "workflows" | "capabilities">,
  { workflow, needs }: Pick<QueuedRun, "workflow" | "needs">,
): WorkerLack | undefined => {
  if (!workflows.includes(workflow)) return { reason: "workflow" };
  const missing = needs.filter((need) => !capabilities.includes(need));
  return missing.length > 0 ? { reason: "capabilities", missing } : undefined;
};
