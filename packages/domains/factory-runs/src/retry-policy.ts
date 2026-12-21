/**
 * The retry policy of a run's attempts (config [retry]): the wait before the next attempt grows by
 * backoffCoefficient from initialIntervalSec up to maxIntervalSec. It applies to a retryable stage
 * failure and to an attempt that lost its lease; a run claimed maxAttempts times is not retried again.
 */
export interface RetryPolicy {
  readonly initialIntervalSec: number;
  readonly backoffCoefficient: number;
  readonly maxIntervalSec: number;
  readonly maxAttempts: number;
}

/** min(maxInterval, initialInterval x coefficient^(attempts - 1)), in seconds. */
export const retryDelaySec = (attempts: number, policy: RetryPolicy): number =>
  Math.min(policy.maxIntervalSec, policy.initialIntervalSec * policy.backoffCoefficient ** Math.max(0, attempts - 1));

/** When a run whose attempt number `attempts` lost its lease at `now` may be claimed again. */
export const nextNotBefore = (attempts: number, policy: RetryPolicy, now: Date): string =>
  new Date(now.getTime() + retryDelaySec(attempts, policy) * 1000).toISOString();
