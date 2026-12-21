import { Effect, Queue, Stream } from "effect";
import { LIVE_EVENT_NAMES } from "@wb/domain/live-events";

export type WorkbenchSseEvent =
  | { readonly _tag: "Connected" }
  | { readonly _tag: "Disconnected" }
  | { readonly _tag: "ServerEvent"; readonly eventType: string };


export const makeSseStream = (): Stream.Stream<WorkbenchSseEvent> =>
  Stream.callback<WorkbenchSseEvent>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (typeof EventSource === "undefined") {
          return null;
        }
        const es = new EventSource("/v1/events");
        es.onopen = () => {
          Queue.offerUnsafe(queue, { _tag: "Connected" });
        };
        es.onerror = () => {
          Queue.offerUnsafe(queue, { _tag: "Disconnected" });
        };
        for (const evName of LIVE_EVENT_NAMES) {
          es.addEventListener(evName, () => {
            Queue.offerUnsafe(queue, { _tag: "ServerEvent", eventType: evName });
          });
        }
        return es;
      }),
      (es) =>
        Effect.sync(() => {
          es?.close();
        }),
    ),
  );
