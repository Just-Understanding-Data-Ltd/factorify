/** How full a queue is, in words. */
import { loweredBy, whySlowed } from "@factorify/application/control-plane/schemas";
import type { QueueRow } from "../../lib/types";

export const queueRoomText = ({
  running,
  limit,
  max_concurrency,
  adapting,
  last_signal,
}: Pick<QueueRow, "running" | "limit" | "max_concurrency" | "adapting" | "last_signal">): string => {
  const room = `running ${running}/${limit}`;
  if (!adapting) return room;
  const lowered = last_signal === null ? "" : ` · last lowered by ${loweredBy(last_signal)}`;
  return `${room} · limit adapts, up to ${max_concurrency}${lowered}`;
};

/** Why a queue that works runs one at a time, or null when it does not. `repeatedFailures` is the operator's setting. */
export const slowedText = (queue: Pick<QueueRow, "status" | "max_concurrency" | "consecutive_failures" | "last_failure_sig">, repeatedFailures: number): string | null => {
  const why = queue.status === "active" ? whySlowed(queue, repeatedFailures) : undefined;
  return why === undefined ? null : `Slowed to one run at a time: ${why}`;
};
