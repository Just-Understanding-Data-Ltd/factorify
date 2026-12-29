/** What a run's diagnosis and the system's say alike. */
import type { FactoryStopRow } from "@domains/factories";
import type { Worker } from "@domains/hosts";
import type { QueueRefusal } from "@domains/queues";
import { dollarsSaid } from "@domains/spend";
import { parseStrings } from "@factorify/runtime";
import type { ClaimExplanation } from "../dispatch";
import type { Finding } from "../../platform/schemas-diagnosis";
import { ago, dollars, duration, oneLine, sentence, START_WORKER, workerName } from "../../platform/words";

/** How many workers or runs a sentence names before it only counts the rest. */
export const NAMED = 5;

export const WHY_THEY_FAIL = "See why they failed: pnpm factorify cp runs.list --status failed --limit 5";

/** For runs of a workflow that no online worker has. */
export const BRING_WORKFLOW =
  "Start a worker that has it. If a new version took its place, name the old one in previousWorkflows of its factory until those runs are over, and start the workers again.";

export const nameOf = ({ worker_id, host_slug }: Pick<Worker, "worker_id" | "host_slug">): string => workerName(worker_id, host_slug);

/** The workflows that a worker has, each as `name@version`. */
export const workflowsOf = ({ workflows_json }: Worker): ReadonlyArray<string> => parseStrings(workflows_json);

export const lastHeardFrom = (worker: Worker, now: number): string => `was last heard from ${ago(worker.last_heartbeat_at, now)}`;

/** That these workers have a workflow and cannot carry it out, with what each says of that. Nothing when none of them says so. */
export const layerFailed = (workers: ReadonlyArray<Worker>, workflow?: string): Finding | undefined => {
  const said = workers.flatMap((worker) =>
    Object.entries(worker.load?.unready ?? {}).flatMap(([key, why]) =>
      worker.status !== "online" || (workflow !== undefined && key !== workflow) ? [] : [`${nameOf(worker)} has ${key}, but cannot carry it out now. ${sentence(oneLine(why))}`],
    ),
  );
  if (said.length === 0) return undefined;
  return {
    code: "layer_failed",
    text: said.slice(0, NAMED).join(" "),
    todo: "Mend that on its machine: the worker tries again by itself, at least every 5 minutes. What only some machines have belongs in an Activity that needs it, and not in the layer.",
  };
};

export const isDraining = (worker: Worker): Pick<Finding, "text" | "todo"> => ({
  text: `${nameOf(worker)} is draining: it takes nothing new until it is started again.`,
  todo: `Start it again on its machine: ${START_WORKER}`,
});

/** `factory` is how the sentence calls it, such as `Its factory`. */
export const factoryStopped = (factory: string, { factory_id, stopped_by, stopped_at, reason }: FactoryStopRow, now: number): Finding => {
  const who = stopped_by === "operator" ? "a person" : "its supervisor";
  const why = reason === "" ? "" : `: ${oneLine(reason)}`;
  return {
    code: "factory_stopped",
    text: sentence(`${factory} was stopped by ${who} ${ago(stopped_at, now)}${why}`),
    todo: `Start it again: pnpm factorify cp factories.start --factoryId ${factory_id}`,
  };
};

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

/** A budget counts anew when the next calendar month of UTC begins. */
const nextMonth = (now: number): string => {
  const at = new Date(now);
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)).toISOString();
};

/**
 * The command that gives a workspace its budget with one limit changed. It names the others as they are, because a budget
 * that is set takes the place of the whole one before.
 */
const setBudget = (workspaceId: string, limits: NonNullable<ClaimExplanation["workspace"]>["limits"], change: "monthly" | "concurrency"): string => {
  const usd = (millicents: number): string => String(millicents / 100_000);
  const kept = (option: string, value: number | null, said: (value: number) => string): ReadonlyArray<string> => (value === null ? [] : [`--${option} ${said(value)}`]);
  const options = [
    ...(change === "monthly" ? ["--monthly-usd <dollars>"] : kept("monthly-usd", limits.monthlyCapMillicents, usd)),
    ...kept("per-run-usd", limits.perRunCapMillicents, usd),
    ...(change === "concurrency" ? [`--max-concurrent-runs ${(limits.maxConcurrentRuns ?? 0) + 1}`] : kept("max-concurrent-runs", limits.maxConcurrentRuns, String)),
  ];
  return `pnpm factorify workspaces set-budget ${workspaceId} ${options.join(" ")}`;
};

/** That the budget of a run's workspace keeps it where it is: its month is spent, or as many of its runs are running as may. */
export const heldByWorkspace = (workspaceId: string, hold: NonNullable<ClaimExplanation["workspace"]>, now: number): Finding => {
  if (hold.reason === "concurrency") {
    return {
      code: "workspace_concurrency",
      text: `Its workspace "${workspaceId}" has ${hold.running} of its runs running, and may have ${hold.atMost} at once. It goes on when one of them ends or waits.`,
      todo: `To let more run at once, raise the limit: ${setBudget(workspaceId, hold.limits, "concurrency")}`,
    };
  }
  const todo = `To go on now, raise the budget: ${setBudget(workspaceId, hold.limits, "monthly")}`;
  if (hold.capMillicents === 0) {
    // A new month lifts nothing: there is no day to wait for.
    return { code: "workspace_budget", text: `Its workspace "${workspaceId}" has a budget of $0.00 for the month, so nothing of it starts until the budget is raised.`, todo };
  }
  if (hold.spentMillicents < hold.capMillicents) {
    // Nothing is used up yet: the runs under way may use it up, and one that ends gives back what it did not spend.
    return {
      code: "workspace_budget",
      text: `Its workspace "${workspaceId}" has spent ${dollarsSaid(hold.spentMillicents)} of its budget of ${dollarsSaid(hold.capMillicents)} for the month, and its runs under way may still spend ${dollarsSaid(hold.reservedMillicents)}, which is all that is left. It goes on when one of them ends and has left something.`,
      todo,
    };
  }
  const until = nextMonth(now);
  return {
    code: "workspace_budget",
    text: `Its workspace "${workspaceId}" has spent its budget for the month: ${dollarsSaid(hold.spentMillicents)} of ${dollarsSaid(hold.capMillicents)}. Nothing of it starts before the next month (UTC), in ${duration(Date.parse(until) - now)}.`,
    todo,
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
