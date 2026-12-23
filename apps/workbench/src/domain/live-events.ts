/**
 * Every event the control plane broadcasts on GET /v1/events. A guard test in the control
 * plane fails when it emits a name missing here, so a new event cannot go unheard.
 */
export const LIVE_EVENT_NAMES = [
  "run.created",
  "run.completed",
  "run.status",
  "run.resumed",
  "run.child_spawned",
  "run.activity",
  "run.message",
  "agent.stream",
  "workflow.signal",
  "schedule.triggered",
  "schedule.updated",
  "queue.pushed",
  "queue.created",
  "queue.status",
  "worker.registered",
  "worker.heartbeat",
  "worker.draining",
  "worker.resumed",
  "worker.deregistered",
  "worker.reclaimed",
  "approval.resolved",
  "annotation.created",
  "review-settings.updated",
  "review-settings.reset",
  "andon.triggered",
  "gepa.candidate_created",
  "gepa.updated",
  "bandit.updated",
  "metric.recorded",
  "provider.updated",
  "webhook.updated",
] as const;

export type RefreshScope = "dashboard" | "run-detail" | "annotate" | "bandits" | "all";

/** Which cached queries an event can make stale. */
export const refreshScopeForEvent = (eventType: string): RefreshScope => {
  // agent.stream arrives for every streamed chunk and only changes the open run's transcript.
  if (eventType === "agent.stream") return "run-detail";
  if (eventType.startsWith("worker.") || eventType.startsWith("andon.")) return "dashboard";
  if (eventType.startsWith("gepa.") || eventType.startsWith("bandit.")) return "bandits";
  if (eventType.startsWith("approval.") || eventType.startsWith("annotation.") || eventType.startsWith("review-settings.")) return "annotate";
  return "all";
};

/** Every part that one of these events can make stale, each once. "all" holds the others. */
export const staleScopes = (eventTypes: ReadonlyArray<string>): ReadonlyArray<RefreshScope> => {
  const scopes = new Set(eventTypes.map(refreshScopeForEvent));
  return scopes.has("all") ? ["all"] : [...scopes];
};

/**
 * What to refresh when the event stream (re)connects. Events sent while it was down are lost (the
 * control plane also ends old streams at its subscriber cap and on restart), so a reconnect makes
 * every cached query suspect. The first connection needs nothing: the queries just loaded.
 */
export const refreshScopeOnStreamConnect = (connectedBefore: boolean): RefreshScope | null =>
  connectedBefore ? "all" : null;
