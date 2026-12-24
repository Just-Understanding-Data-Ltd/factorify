/**
 * Every event that GET /v1/events broadcasts for open pages. A browser's EventSource delivers only the names it listens
 * for, so the workbench listens for each of these.
 */
export const LIVE_EVENT_NAMES = [
  "run.created",
  "run.completed",
  "run.status",
  "run.resumed",
  "run.child_spawned",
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
  "approval-rule.updated",
  "factory.stopped",
  "factory.started",
  "supervisor.updated",
  "notification.raised",
  "notification.read",
  "andon.triggered",
  "gepa.candidate_created",
  "gepa.updated",
  "bandit.updated",
  "metric.recorded",
  "provider.updated",
  "webhook.updated",
] as const;

export type LiveEventName = (typeof LIVE_EVENT_NAMES)[number];
