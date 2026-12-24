import type { FactoryEventType } from "@domains/factory-runs";
import { Effect, Schedule } from "effect";
import type { LiveEventName } from "./live-event-names";
import type { SseEvent } from "./schemas";
import { oneLine } from "./words";

export interface EventBus {
  /** A factory event is also announced under its own type, for other subscribers: the workbench does not listen for those. */
  readonly emit: (type: LiveEventName | FactoryEventType, payload: SseEvent["payload"]) => void;
  /** onEvict runs when the bus drops this listener to make room; close its connection then. */
  readonly subscribe: (listener: (event: SseEvent) => void, onEvict?: () => void) => () => void;
  readonly subscriberCount: () => number;
}

const MAX_SSE_SUBSCRIBERS = 128;

export const makeEventBus = (): EventBus => {
  const listeners = new Map<(event: SseEvent) => void, (() => void) | undefined>();
  return {
    emit: (type, payload) => {
      const event: SseEvent = { type, timestamp: new Date().toISOString(), payload };
      for (const fn of Array.from(listeners.keys())) {
        try {
          fn(event);
        } catch {
          listeners.delete(fn);
        }
      }
    },
    subscribe: (listener, onEvict) => {
      if (listeners.size >= MAX_SSE_SUBSCRIBERS) {
        const oldest = listeners.entries().next().value;
        if (oldest) {
          listeners.delete(oldest[0]);
          oldest[1]?.();
        }
      }
      listeners.set(listener, onEvict);
      return () => {
        listeners.delete(listener);
      };
    },
    subscriberCount: () => listeners.size,
  };
};

export interface AlertNotifier {
  /** Never fails: the alert is recorded already, and one that cannot be emailed is named in the log. */
  readonly sendAlert: (params: {
    readonly title: string;
    readonly detail: string;
    readonly fromAddress: string;
    readonly toAddress: string;
  }) => Effect.Effect<void>;
}

/** Sending an email holds up whoever tells the alert, which may be a worker that waits 15 seconds for an answer. */
const EMAIL_TIMEOUT = "12 seconds";

export const makeResendNotifier = (apiKey?: string): AlertNotifier => ({
  sendAlert: (params) => {
    // No address is set by default: the alert is still recorded, just not emailed.
    if (!apiKey || !params.fromAddress || !params.toAddress) return Effect.void;
    // Resend sends no second email for a request that has the key of an earlier one.
    const key = crypto.randomUUID();
    return Effect.tryPromise({
      try: (signal) =>
        fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify({
            from: params.fromAddress,
            to: [params.toAddress],
            subject: `[Factorify Alert] ${oneLine(params.title)}`,
            text: `${params.title}\n\n${params.detail}\n`,
          }),
          signal,
        }).then((res) => res.text().then(() => res)),
      // Only its name: the message can hold the Authorization header. What the network did wrong has a cause.
      catch: (err) => ({ why: err instanceof Error ? err.name : "unknown error", passes: err instanceof Error && err.cause !== undefined }),
    }).pipe(
      Effect.flatMap(({ ok, status }) => (ok ? Effect.void : Effect.fail({ why: `HTTP ${status}`, passes: status === 429 || status >= 500 }))),
      Effect.retry({ while: ({ passes }) => passes, schedule: Schedule.exponential("500 millis"), times: 4 }),
      Effect.timeoutOrElse({ duration: EMAIL_TIMEOUT, orElse: () => Effect.fail({ why: "no answer", passes: true }) }),
      Effect.catch(({ why }) => Effect.logWarning(`Alert "${params.title}" could not be emailed: ${why}`)),
    );
  },
});
