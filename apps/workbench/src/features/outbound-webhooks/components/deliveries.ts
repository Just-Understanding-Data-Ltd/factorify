/** What an outbound webhook was sent and is to be sent, the newest first: what each told of, how the receiver answered, and how often it was tried. */
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { detailClass } from "@wb/components/shared/list-row";
import { RunLink } from "@wb/components/shared/run-link";
import { Button } from "@wb/components/ui/button";
import { Skeleton } from "@wb/components/ui/skeleton";
import { deliveryInWords } from "@wb/features/outbound-webhooks/outbound-words";
import { OutboundDeliveriesQuery } from "@wb/features/outbound-webhooks/queries";
import { fmtDayAndTime } from "@wb/lib/format";
import { refresh } from "@wb/lib/queries";
import { lastLoaded, whyNotLoaded } from "@wb/lib/results";
import type { OutboundDelivery } from "@wb/lib/types";
import { cn, sentence } from "@wb/lib/utils";

const Message = UiSchema.TaggedEnum({ AskedForAll: {}, Retried: {} });

/** As many as are shown before somebody asks for the rest. */
const FEW = 8;

const Delivery = <Msg>(h: Html.H<Msg>, { delivery, now }: { readonly delivery: OutboundDelivery; readonly now: number }) => {
  const { dot, outcome, tries, answer, why } = deliveryInWords(delivery, now);
  // On a wide page the times are a column before what came of each, and on a phone they are at the end of the line.
  return h.li.key(delivery.id).class("flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-xs @min-[40rem]/row:flex-row-reverse @min-[40rem]/row:flex-nowrap @min-[40rem]/row:justify-end").children(
    h.div.class("flex min-w-0 items-baseline gap-2").children(
      h.span.class(cn("size-1.5 shrink-0 -translate-y-px rounded-full", dot)),
      h.div.class("min-w-0 space-y-0.5 leading-relaxed").children(
        h.p.class("flex flex-wrap items-baseline gap-x-2 text-muted-foreground").children(
          h.span.class("font-medium text-foreground").children(outcome),
          h.code.class("font-mono text-[11px] wrap-anywhere").children(delivery.eventType),
          answer === null ? null : h.span.class("tabular-nums").children(answer),
          h.span.children(tries),
          delivery.runId === null ? null : RunLink(h, { class: "text-foreground/90", runId: delivery.runId }).children("Its run"),
        ),
        why === null ? null : h.p.class(cn("wrap-anywhere", delivery.status === "delivered" ? "text-muted-foreground" : "text-red-300")).children(why),
      ),
    ),
    h.span.class("shrink-0 pl-3.5 text-muted-foreground sm:pl-0 @min-[40rem]/row:w-40").children(sentence(fmtDayAndTime(delivery.createdAt, now))),
  );
};

export const Deliveries = Html.component({
  name: "OutboundDeliveries",
  props: Schema.Struct({ webhookId: Schema.String, now: Schema.Number }),
  model: Schema.Struct({ all: Schema.Boolean }),
  message: Message,
  queries: { deliveries: { query: OutboundDeliveriesQuery, args: ({ props: { webhookId } }) => ({ webhookId }) } },
}).make({
  init: () => ({ all: false }),
  update: {
    AskedForAll: ($) => $.evolve({ all: true }),
    Retried: ($) => $.run(refresh("outbound-webhooks")),
  },
  view: (h, { all }) => {
    const deliveries = lastLoaded(h.queries.deliveries);
    return h.div.class("mt-3 space-y-3 border-t border-border/50 pt-3").children(
      deliveries === null
        ? AsyncResult.isFailure(h.queries.deliveries)
          ? h.p.attr("role", "alert").class("flex flex-wrap items-center gap-x-2 text-xs text-red-300").children(
              h.span.class("min-w-0 wrap-anywhere").children(`The deliveries could not be loaded. ${whyNotLoaded(h.queries.deliveries) ?? ""}`),
              Button(h, { variant: "link", class: "h-auto p-0 text-xs text-foreground underline" }).on("click", () => Message.Retried()).children("Try again"),
            )
          : h.div.attr("aria-busy", "true").class("space-y-2").children(Skeleton(h, { class: "h-4 w-72 max-w-full" }), Skeleton(h, { class: "h-4 w-56 max-w-full" }))
        : deliveries.length === 0
          ? h.p.class(detailClass).children("Nothing was sent to it yet. Send a ping to see that its receiver is reached and checks the signature.")
          : h.ul.class("space-y-2.5").children(
              deliveries.slice(0, all ? undefined : FEW).map((delivery) => Delivery(h, { delivery, now: h.props.now })),
              !all && deliveries.length > FEW
                ? h.li.key("more").children(Button(h, { variant: "link", class: "h-auto border-0 p-0 text-xs" }).on("click", () => Message.AskedForAll()).children(`Show ${deliveries.length - FEW} more`))
                : null,
            ),
      h.p.class(detailClass).children("The newest 100 of the last 30 days. A delivery that failed is tried again up to seven times over a day, and one that the receiver refused outright is given up at once."),
    );
  },
});
