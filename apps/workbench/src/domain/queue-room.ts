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
