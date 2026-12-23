/** What a run's diagnosis and the system's say alike. */
import { Option } from "effect";
import type { Worker } from "@domains/hosts";
import type { QueueRefusal } from "@domains/queues";
import { decodeStrings } from "@factorify/runtime";
import type { ClaimExplanation } from "../dispatch";
import type { Finding } from "../../platform/schemas-diagnosis";
import { ago, dollars, duration, workerName } from "../../platform/words";

/** How many workers or runs a sentence names before it only counts the rest. */
export const NAMED = 5;

export const START_WORKER = "pnpm factorify worker start";
export const WHY_THEY_FAIL = "See why they failed: pnpm factorify cp runs.list --status failed --limit 5";

export const nameOf = ({ worker_id, host_slug }: Pick<Worker, "worker_id" | "host_slug">): string => workerName(worker_id, host_slug);

/** The workflows that a worker has, each as `name@version`. */
export const workflowsOf = ({ workflows_json }: Worker): ReadonlyArray<string> => Option.getOrElse(decodeStrings(workflows_json), () => []);

export const lastHeardFrom = (worker: Worker, now: number): string => `was last heard from ${ago(worker.last_heartbeat_at, now)}`;

export const isDraining = (worker: Worker): Pick<Finding, "text" | "todo"> => ({
  text: `${nameOf(worker)} is draining: it takes nothing new until it is started again.`,
  todo: `Start it again on its machine: ${START_WORKER}`,
});

export const resumeQueue = (queueId: string): string => `Resume it: pnpm factorify cp queues.resume --queueId ${queueId}`;

/** A spend cap counts anew from midnight UTC. */
const tomorrow = (now: number) => {
  const until = new Date(now);
  until.setUTCHours(24, 0, 0, 0);
  return { until: until.toISOString(), text: `before midnight UTC, in ${duration(until.getTime() - now)}` };
};

export const reachedDailyCap = ({ spentMillicents, capMillicents }: NonNullable<ClaimExplanation["dailyCap"]>, now: number): Finding => {
  const { until, text } = tomorrow(now);
  const spent = `${dollars(spentMillicents)} of ${dollars(capMillicents)}, with what the runs under way may still spend`;
  return {
    code: "daily_cap",
    text: `Today's spend cap is reached: ${spent}. Nothing starts ${text}.`,
    todo: "To go on today, raise daily_utc_max_millicents under [spend] in config.toml, and restart the control plane.",
    until,
  };
};

/** `queue` is how the sentence calls it, such as `Its queue "default"`. */
export const spentQueue = (
  queue: string,
  queueId: string,
  { spentMillicents, capMillicents }: Extract<QueueRefusal, { readonly reason: "spent" }>,
  now: number,
): Finding => {
  const { until, text } = tomorrow(now);
  const more = Math.max(2 * capMillicents, 100_000);
  return {
    code: "queue_spent",
    text: `${queue} has spent its cap for today: ${dollars(spentMillicents)} of ${dollars(capMillicents)}, with what its runs may still spend. It starts nothing ${text}.`,
    todo: `To go on today, raise it, for example to ${dollars(more)}: pnpm factorify cp queues.create --id ${queueId} --spendCapMillicents ${more}`,
    until,
  };
};

/** Why a queue takes one run at a time, or undefined when it does not, or never took more. */
export const whySlowed = (
  {
    max_concurrency,
    consecutive_failures,
    last_failure_sig,
  }: { readonly max_concurrency: number; readonly consecutive_failures: number; readonly last_failure_sig: string | null },
  repeatedFailures: number,
): string | undefined => {
  if (max_concurrency <= 1 || consecutive_failures < Math.max(1, repeatedFailures)) return undefined;
  const failures = consecutive_failures === 1 ? "a run failed" : `${consecutive_failures} runs in a row failed the same way`;
  return `${failures}${last_failure_sig ? ` (${last_failure_sig})` : ""}. It speeds up again when a run passes.`;
};
