/** An adaptive queue's limit after one of its attempts ended: what the attempt says, and the event of a change. */
import type { FactorifyConfig } from "@tx-agent-kit/config";
import { appendFactoryEvent, attemptStartedAt, type FactoryEventEnvelope, makeFactoryEventEnvelope, stepPace } from "@tx-agent-kit/factory-runs";
import { adjustQueueLimit, classifyErrorSignal, isSlow } from "@tx-agent-kit/queues";
import type { ControlPlaneSqlite } from "@tx-agent-kit/runtime";

export interface QueueAttempt {
  readonly runId: string;
  readonly attempt: number;
  readonly factoryId: string;
  readonly armId: string;
  readonly queueId: string;
  readonly workerId: string;
  readonly at: string;
  /** `let_go`: it put its run down for a wait or for another worker. */
  readonly ended: "passed" | "let_go" | { readonly signature: string | undefined; readonly message: string | undefined };
}

/**
 * Adjust the limit of the attempt's queue, once the attempt no longer counts as running. Joins the
 * transaction that ended the attempt, which happens once, so an attempt adjusts the limit at most once.
 * Answers the recorded event, for the caller to announce. Does nothing while queues are not adaptive.
 */
export const adaptQueueLimit = (
  db: ControlPlaneSqlite,
  settings: FactorifyConfig["adaptiveQueues"],
  attempt: QueueAttempt,
): ReadonlyArray<FactoryEventEnvelope> => {
  if (!settings.enabled) return [];
  const { runId, queueId, factoryId, workerId, at, ended } = attempt;
  const failure = typeof ended === "string" ? undefined : classifyErrorSignal(ended);
  const slow = failure === undefined && settings.slowStepFactor > 0 && isSlow(stepPace(db, attempt), settings.slowStepFactor);
  const change = adjustQueueLimit(db, settings, {
    queueId,
    startedAt: attemptStartedAt(db, runId, attempt.attempt) ?? at,
    at,
    signal: slow ? "slow" : failure,
    good: ended === "passed",
  });
  if (!change) return [];
  return [
    appendFactoryEvent(
      db,
      makeFactoryEventEnvelope({
        eventType: "queue_limit_changed",
        actor: "system:adaptive-queues",
        runId,
        factoryId,
        queueId,
        workerId,
        occurredAt: at,
        payload: { from: change.from, to: change.to, signal: change.signal },
      }),
    ).event,
  ];
};
