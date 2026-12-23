import { LIVE_EVENT_NAMES, type LiveEventName } from "@factorify/application/control-plane/schemas";
import { Effect, Queue, Stream } from "effect";
import { staleScopes } from "@wb/domain/live-events";
import type { RefreshScope } from "@wb/queries/tags";

type Heard = "open" | LiveEventName;

type WorkbenchSseEvent =
  | { readonly _tag: "Connected" }
  | { readonly _tag: "Stale"; readonly scope: RefreshScope };

/**
 * What the control plane's events make stale, at most once a second for each part. A refresh starts the reads that are
 * under way again, so one for each event would keep a busy page from ever getting an answer. Reads that take longer
 * than a second are still started again; if that shows, hold the next refresh until the last one has answered.
 */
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
    Stream.groupedWithin(1024, "1 second"),
    Stream.flatMap((heard) => {
      const events = heard.filter((name) => name !== "open");
      const stale = staleScopes(events).map((scope): WorkbenchSseEvent => ({ _tag: "Stale", scope }));
      return Stream.fromIterable<WorkbenchSseEvent>(events.length < heard.length ? [{ _tag: "Connected" }, ...stale] : stale);
    }),
  );
