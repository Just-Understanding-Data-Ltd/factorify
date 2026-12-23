import { readFileSync } from "node:fs";
import { Effect, Option, Schema } from "effect";
import {
  type FactoryEventType,
  buildR2SignedRequest,
  openR2ObjectStream,
  putR2Buffer,
  putR2File,
  type R2S3Config,
} from "@domains/factory-runs";
import type { LiveEventName } from "./live-event-names";
import { ControlPlaneError, type SseEvent } from "./schemas";

/** Resend answers a sent email with its id; only that field is read. */
const decodeResendResponse = Schema.decodeOption(Schema.fromJsonString(Schema.Struct({ id: Schema.optional(Schema.String) })));

export { buildR2SignedRequest, openR2ObjectStream, putR2Buffer, putR2File, type R2S3Config };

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
  readonly sendAlert: (params: {
    readonly title: string;
    readonly detail: string;
    readonly fromAddress: string;
    readonly toAddress: string;
  }) => Effect.Effect<{ readonly delivered: boolean; readonly id?: string }>;
}

export const makeResendNotifier = (apiKey?: string): AlertNotifier => ({
  sendAlert: (params) => {
    // No address is set by default: the alert is still recorded, just not emailed.
    if (!apiKey || !params.fromAddress || !params.toAddress) return Effect.succeed({ delivered: false });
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
        }).then((r) =>
          r.ok
            ? r.text().then((body) => {
                const id = Option.getOrUndefined(decodeResendResponse(body))?.id;
                return { delivered: true, ...(id ? { id } : {}) };
              })
            : { delivered: false },
        ),
      catch: () => ({ delivered: false }),
    }).pipe(Effect.catch(() => Effect.succeed({ delivered: false })));
  },
});

export const uploadFileToR2S3 = (params: {
  readonly cfg: R2S3Config;
  readonly localPath: string;
  readonly key: string;
  readonly contentType: string;
}): Effect.Effect<
  { readonly key: string; readonly uri: string; readonly sha256: string; readonly bytes: number },
  ControlPlaneError
> =>
  Effect.gen(function* () {
    const body = yield* Effect.try({
      try: () => readFileSync(params.localPath),
      catch: (err) =>
        new ControlPlaneError({
          code: "external_error",
          message: `Read local file failed: ${err instanceof Error ? err.message : String(err)}`,
        }),
    });
    return yield* putR2Buffer({
      cfg: params.cfg,
      key: params.key,
      body,
      contentType: params.contentType,
    }).pipe(
      Effect.mapError((err) => new ControlPlaneError({ code: "external_error", message: err.message })),
    );
  });
