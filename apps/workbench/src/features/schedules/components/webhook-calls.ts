/** The last calls of a webhook: when each came, and the run that it started or why it started none. */
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Skeleton } from "@wb/components/ui/skeleton";
import { detailClass } from "@wb/features/schedules/components/list-row";
import { RunLink } from "@wb/features/schedules/components/run-link";
import { WebhookCallsQuery } from "@wb/features/schedules/queries";
import { callInWords } from "@wb/features/schedules/webhook-words";
import { fmtDayAndTime } from "@wb/lib/format";
import { refresh } from "@wb/lib/queries";
import { lastLoaded } from "@wb/lib/results";
import type { WebhookCall } from "@wb/lib/types";
import { cn, sentence } from "@wb/lib/utils";

const Message = UiSchema.TaggedEnum({ AskedForAll: {}, Retried: {} });

/** As many as are shown before somebody asks for the rest. */
const FEW = 8;

const Call = <Msg>(h: Html.H<Msg>, { call, now }: { readonly call: WebhookCall; readonly now: number }) => {
  const { text, runId, isTest } = callInWords(call);
  // On a wide page the times are a column before what came of each, and on a phone they are at the end of the line.
  return h.li.key(call.id).class("flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-xs @min-[40rem]/row:flex-row-reverse @min-[40rem]/row:flex-nowrap @min-[40rem]/row:justify-end").children(
    h.span.class("flex min-w-0 items-baseline gap-2").children(
      h.span.class(cn("size-1.5 shrink-0 -translate-y-px rounded-full", call.status === "enqueued" ? "bg-emerald-400" : "bg-foreground/25")),
      h.span.class("min-w-0 leading-relaxed wrap-anywhere text-muted-foreground").children(
        runId === undefined ? text : RunLink(h, { class: "text-foreground", runId }).children(text),
        isTest ? ", from a test" : null,
      ),
    ),
    h.span.class("shrink-0 pl-3.5 text-muted-foreground sm:pl-0 @min-[40rem]/row:w-40").children(sentence(fmtDayAndTime(call.created_at, now))),
  );
};

export const WebhookCalls = Html.component({
  name: "WebhookCalls",
  props: Schema.Struct({ triggerId: Schema.String, now: Schema.Number }),
  model: Schema.Struct({ all: Schema.Boolean }),
  message: Message,
  queries: { calls: { query: WebhookCallsQuery, args: ({ props: { triggerId } }) => ({ triggerId }) } },
}).make({
  init: () => ({ all: false }),
  update: {
    AskedForAll: ($) => $.evolve({ all: true }),
    Retried: ($) => $.run(refresh("webhooks")),
  },
  view: (h, { all }) => {
    const calls = lastLoaded(h.queries.calls);
    return h.div.class("mt-3 space-y-3 border-t border-border/50 pt-3").children(
      calls === null
        ? AsyncResult.isFailure(h.queries.calls)
          ? h.p.class("flex flex-wrap items-center gap-x-2 text-xs text-red-300").children(
              "The last calls could not be loaded.",
              Button(h, { variant: "link", class: "h-auto p-0 text-xs text-foreground underline" }).on("click", () => Message.Retried()).children("Try again"),
            )
          : Skeleton(h, { class: "h-4 w-56 max-w-full" })
        : h.ul.class("space-y-2").children(
            calls.slice(0, all ? undefined : FEW).map((call) => Call(h, { call, now: h.props.now })),
            !all && calls.length > FEW
              ? h.li.key("more").children(Button(h, { variant: "link", class: "h-auto border-0 p-0 text-xs" }).on("click", () => Message.AskedForAll()).children(`Show ${calls.length - FEW} more`))
              : null,
          ),
      h.p.class(detailClass).children("Not in this list: repeats of a call that came before, and calls that were refused, with a wrong signature, without what the factory needs or while the webhook was off."),
    );
  },
});
