/** An adaptive queue's limit after one of its attempts ended: what the attempt says, and the event of a change. */
import type { FactorifyConfig } from "@factorify/config";
import { appendFactoryEvent, attemptStartedAt, failedByChild, type FactoryEventEnvelope, makeFactoryEventEnvelope, stepPace } from "@domains/factory-runs";
import { adjustQueueLimit, classifyErrorSignal, type CongestionSignal, isSlow, type QueueRules } from "@domains/queues";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { SUPERVISOR_QUEUE_ID } from "@factorify/supervisor/launch";

/** What the operator's settings say about how much of a queue may run at once. */
export const queueRules = ({ adaptiveQueues, alerts }: FactorifyConfig): QueueRules => ({
  adaptive: adaptiveQueues.enabled,
  repeatedFailures: alerts.andonConsecutiveFailures,
  neverSlowed: SUPERVISOR_QUEUE_ID,
});

/**
 * What a run's failure says about how much the outside can take. A child run's failure has told its own
 * queue already, so it says nothing when its parent fails with it. Only a step is tried again (`retryable`),
 * and what a step failed with is the run's own.
 */
export const overloadSignal = (
  db: ControlPlaneSqlite,
  failure: { readonly runId: string; readonly signature: string | undefined; readonly message: string | undefined; readonly retryable: boolean },
): CongestionSignal | undefined => {
  const { runId, signature, retryable } = failure;
  const signal = classifyErrorSignal(failure);
  return signal !== undefined && signature !== undefined && !retryable && failedByChild(db, runId, signature) ? undefined : signal;
};

interface QueueAttempt {
  readonly runId: string;
  readonly attempt: number;
  readonly factoryId: string;
  readonly armId: string;
  readonly queueId: string;
  readonly workerId: string;
  readonly at: string;
  /** `let_go`: it put its run down for a wait or for another worker. */
  readonly ended: "passed" | "failed" | "let_go";
  /** What a failure said about how much the outside can take. */
  readonly signal?: CongestionSignal | undefined;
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
  const { runId, queueId, factoryId, workerId, at, ended, signal } = attempt;
  const slow = signal === undefined && settings.slowStepFactor > 0 && isSlow(stepPace(db, attempt), settings.slowStepFactor);
  const change = adjustQueueLimit(db, settings, {
    queueId,
    startedAt: attemptStartedAt(db, runId, attempt.attempt) ?? at,
    at,
    signal: slow ? "slow" : signal,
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
