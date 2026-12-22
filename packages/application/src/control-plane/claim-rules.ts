/**
 * What a claim asks of a worker. The claim follows these rules, and the diagnosis of a run that is not
 * moving gives them as its reasons, so the two cannot come to say different things.
 */
import type { FactorifyConfig } from "@factorify/config";
import type { WorkerClaimProfile } from "@factorify/hosts";
import type { QueueRules } from "@factorify/queues";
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
