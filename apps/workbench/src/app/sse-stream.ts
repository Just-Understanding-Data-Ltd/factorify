import { LIVE_EVENT_NAMES, type LiveEventName } from "@factorify/application/control-plane/schemas";
import { Effect, Queue, Schedule, Stream } from "effect";
import { staleScopes } from "@wb/app/live-events";
import type { RefreshScope } from "@wb/lib/tags";

type Heard = "open" | "lost" | LiveEventName;

type WorkbenchSseEvent =
  | { readonly _tag: "Connected" }
  /** The connection broke, or could not be made. It is tried again after a few seconds, and each time that fails says so again. */
  | { readonly _tag: "Lost" }
  | { readonly _tag: "Stale"; readonly scope: RefreshScope };

/** What the control plane's events make stale, at most once a second for each part: a busy run sends many. */
export const makeSseStream = () =>
  Stream.callback<Heard>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (typeof EventSource === "undefined") {
          return null;
        }
        const es = new EventSource("/v1/events");
        es.onopen = () => {
          Queue.offerUnsafe(queue, "open");
        };
        es.onerror = () => {
          Queue.offerUnsafe(queue, "lost");
          // A browser asks again after a lost connection, but never after an answer that is no event stream, such as
          // the 502 of a proxy while the control plane restarts.
          if (es.readyState === EventSource.CLOSED) {
            Queue.endUnsafe(queue);
          }
        };
        for (const evName of LIVE_EVENT_NAMES) {
          es.addEventListener(evName, () => {
            Queue.offerUnsafe(queue, evName);
          });
        }
        return es;
      }),
      (es) =>
        Effect.sync(() => {
          es?.close();
        }),
    ),
  ).pipe(
    Stream.repeat(Schedule.spaced("5 seconds")),
    Stream.groupedWithin(1024, "1 second"),
    Stream.flatMap((heard) => {
      const events = heard.filter((name) => name !== "open" && name !== "lost");
      const stood = heard.flatMap((name): ReadonlyArray<WorkbenchSseEvent> => (name === "open" ? [{ _tag: "Connected" }] : name === "lost" ? [{ _tag: "Lost" }] : []));
      return Stream.fromIterable<WorkbenchSseEvent>([...stood, ...staleScopes(events).map((scope): WorkbenchSseEvent => ({ _tag: "Stale", scope }))]);
    }),
  );
