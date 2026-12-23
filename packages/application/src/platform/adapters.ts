import type { FactoryEventType } from "@domains/factory-runs";
import { Effect } from "effect";
import type { LiveEventName } from "./live-event-names";
import type { SseEvent } from "./schemas";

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

export const makeResendNotifier = (apiKey?: string): AlertNotifier => ({
  sendAlert: (params) => {
    // No address is set by default: the alert is still recorded, just not emailed.
    if (!apiKey || !params.fromAddress || !params.toAddress) return Effect.void;
    return Effect.tryPromise({
      try: () =>
        fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: params.fromAddress,
            to: [params.toAddress],
            subject: `[Factorify Alert] ${params.title}`,
            text: `${params.title}\n\n${params.detail}\n`,
          }),
          signal: AbortSignal.timeout(15_000),
        }).then((res) => res.text().then(() => res)),
      // Only its name: the message can hold the Authorization header.
      catch: (err) => (err instanceof Error ? err.name : "unknown error"),
    }).pipe(
      Effect.flatMap((res) => (res.ok ? Effect.void : Effect.fail(`HTTP ${res.status}`))),
      Effect.catch((why) => Effect.logWarning(`Alert "${params.title}" could not be emailed: ${why}`)),
    );
  },
});
