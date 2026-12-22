/** How full a queue is, in words. */
import type { QueueRow } from "./rows";

/** What last lowered a limit that adapts, by the signal the control plane keeps. */
const LOWERED_BY: Readonly<Record<string, string>> = {
  rate_limit: "a rate limit",
  overload: "an overloaded service",
  memory: "a lack of memory",
  timeout: "a timeout",
  unreachable: "a service that did not answer",
  slow: "steps slower than usual",
};

export const queueRoomText = ({
  running,
  limit,
  max_concurrency,
  adapting,
  last_signal,
}: Pick<QueueRow, "running" | "limit" | "max_concurrency" | "adapting" | "last_signal">): string => {
  const room = `running ${running}/${limit}`;
  if (!adapting) return room;
  const lowered = last_signal === null ? "" : ` · last lowered by ${LOWERED_BY[last_signal] ?? last_signal}`;
  return `${room} · limit adapts, up to ${max_concurrency}${lowered}`;
};

/**
 * Why a queue that works runs one at a time, or null when it does not. `repeatedFailures` is the operator's
 * setting for how many identical failures in a row slow a queue; the control plane reads one below 1 as 1.
 */
export const slowedText = (
  { status, max_concurrency, consecutive_failures, last_failure_sig }: Pick<QueueRow, "status" | "max_concurrency" | "consecutive_failures" | "last_failure_sig">,
  repeatedFailures: number,
): string | null => {
  if (status !== "active" || max_concurrency <= 1 || consecutive_failures < Math.max(1, repeatedFailures)) return null;
  const failures = consecutive_failures === 1 ? "1 failure" : `${consecutive_failures} identical failures in a row`;
  return `Slowed to one run at a time: ${failures}${last_failure_sig ? ` (${last_failure_sig})` : ""}. It speeds up again when a run passes.`;
};
