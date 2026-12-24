/** What a queue or a worker does now and how much it takes on, in words. */
import { loweredBy, whySlowed } from "@factorify/application/control-plane/schemas";
import { fmtUsd } from "../../lib/format";
import type { QueueRow, WorkerRow } from "../../lib/types";

interface Room {
  readonly running: number;
  readonly queued?: number | undefined;
  /** How many it takes on at once now, and how many when nothing holds it back. */
  readonly limit: number;
  readonly most: number;
}

export const roomText = ({ running, queued = 0, limit, most }: Room): string => {
  const busy = [running > 0 && `${running} running`, queued > 0 && `${queued} queued`].filter((words) => words).join(", ") || "Nothing running";
  const takes = limit === 1 ? "One at a time" : `Up to ${limit} at once`;
  return `${busy}. ${takes}${limit < most ? ` for now, and up to ${most} when all goes well` : ""}.`;
};

export const queueText = ({
  adapting,
  last_signal: signal,
  limit,
  max_concurrency: most,
  queued,
  running,
  spend_cap_millicents: cap,
}: Pick<QueueRow, "adapting" | "last_signal" | "limit" | "max_concurrency" | "queued" | "running" | "spend_cap_millicents">): string =>
  [
    roomText({ running, queued, limit, most }),
    adapting && signal !== null && limit < most && `Last lowered by ${loweredBy(signal)}.`,
    cap !== null && `Spends up to ${fmtUsd(cap)} a day (UTC).`,
  ]
    .filter((words) => words)
    .join(" ");

/** Why a queue that works runs one at a time, or null when it does not. `repeatedFailures` is the operator's setting. */
export const slowedText = (queue: Pick<QueueRow, "status" | "max_concurrency" | "consecutive_failures" | "last_failure_sig">, repeatedFailures: number): string | null => {
  const why = queue.status === "active" ? whySlowed(queue, repeatedFailures) : undefined;
  return why === undefined ? null : `Slowed to one run at a time: ${why}`;
};

type WorkerQueueLoad = NonNullable<WorkerRow["load"]>["queues"][number];

export const workerQueueText = ({ limit, running, slots, waiting }: Pick<WorkerQueueLoad, "limit" | "running" | "slots" | "waiting">): string =>
  `${roomText({ running, queued: waiting, limit, most: slots })}${running > limit ? " Over its limit until some finish." : ""}`;
