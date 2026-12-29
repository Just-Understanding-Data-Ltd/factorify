/** An outbound webhook in the list: where it sends, whose runs and what it is told of, how its last try went, and what can be done with it. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { ListRow, type RowControls, RowWarning } from "@wb/components/shared/list-row";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import type { MenuAction } from "@wb/components/ui/menu";
import { eventInWords, isForEveryRun, lastTryInWords, STANDING_WORDS, type Standing, standingOf, turnedOffWhy, waitingInWords } from "@wb/features/outbound-webhooks/outbound-words";
import { fmtList } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { ChevronRightIcon, LockKeyholeIcon, PencilIcon, SendIcon, Trash2Icon } from "@wb/lib/icons";
import type { OutboundWebhookView } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const ACTIONS = [
  { value: "ping", label: "Send a ping", icon: SendIcon },
  { value: "edit", label: "Edit", icon: PencilIcon },
  { value: "rotate", label: "Rotate the secret", icon: LockKeyholeIcon },
  { value: "delete", label: "Delete", icon: Trash2Icon, destructive: true },
] as const satisfies ReadonlyArray<MenuAction>;
export type OutboundAction = (typeof ACTIONS)[number]["value"];

/** The colours of the label that says how it stands. Each says it in words too. */
const STANDING: Readonly<Record<Standing, string>> = {
  active: "border-emerald-500/30 bg-emerald-500/15 text-emerald-300",
  paused: "border-border bg-foreground/5 text-muted-foreground",
  "turned-off": "border-rose-500/30 bg-rose-500/15 text-rose-300",
};

/** Opens and closes what it was sent. */
const DeliveriesToggle = <Msg>(h: Html.H<Msg>, { name, open, onToggle }: { readonly name: string; readonly open: boolean; readonly onToggle: Msg }) =>
  Button(h, { variant: "link", class: "h-auto gap-0.5 border-0 p-0 text-xs font-normal text-muted-foreground hover:text-foreground" })
    .attrs({ "aria-expanded": open ? "true" : "false", "aria-label": `Deliveries of ${name}` })
    .on("click", () => onToggle)
    .children("Deliveries", Icon(h, ChevronRightIcon, { class: cn("size-3.5 transition-transform motion-reduce:transition-none", open && "rotate-90") }));

export const OutboundRow = <Msg, R = never>(
  h: Html.H<Msg>,
  opts: RowControls<Msg, OutboundAction> & {
    readonly webhook: OutboundWebhookView;
    readonly now: number;
    /** What it was sent, while that is shown. */
    readonly deliveries: View.Input<Msg, R>;
    readonly deliveriesOpen: boolean;
    readonly onDeliveries: Msg;
  },
) => {
  const { webhook, now, deliveries, deliveriesOpen, onDeliveries, ...controls } = opts;
  const { id, name, enabled, events } = webhook;
  const standing = standingOf(webhook);
  const why = turnedOffWhy(webhook);
  const waiting = waitingInWords(webhook);
  return ListRow(
    h,
    {
      ...controls,
      id,
      name,
      on: enabled,
      // A webhook that is off is sent nothing, so the control plane would refuse the ping.
      actions: ACTIONS.map((action) => (action.value === "ping" && !enabled ? { ...action, disabled: true } : action)),
      about: [
        h.p.class("font-mono text-xs leading-relaxed break-all text-muted-foreground").children(webhook.url),
        h.div.class("flex flex-wrap items-center gap-1.5 pt-1").children(
          Badge(h, { variant: "outline", class: cn("text-[11px]", STANDING[standing]) }).children(STANDING_WORDS[standing]),
          isForEveryRun(webhook)
            ? Badge(h, { variant: "outline", class: "text-[11px] text-foreground/80" }).attr("title", "It is told of the runs of every workspace, and of none").children("Every run")
            : Badge(h, { variant: "outline", class: "max-w-full text-[11px] text-foreground/80" })
                .attr("title", "The workspace whose runs it is told of")
                .children(h.span.class("sr-only").children("Workspace "), h.span.class("truncate").children(webhook.workspaceId)),
        ),
        h.p.class("pt-0.5 text-xs leading-relaxed text-muted-foreground").children(
          events.length === 0 ? "Told of nothing" : `Told when a run ${fmtList(events.map(eventInWords))}`,
        ),
      ],
      facts: [
        lastTryInWords(webhook, now),
        {
          text: waiting.text,
          quiet: waiting.quiet ?? false,
          detail: h.span.class("flex flex-wrap items-baseline gap-x-2 @min-[46rem]/row:block").children(
            waiting.detail === undefined ? null : h.span.class("block").children(waiting.detail),
            DeliveriesToggle(h, { name, open: deliveriesOpen, onToggle: onDeliveries }),
          ),
        },
      ],
    },
    why === null ? null : RowWarning(h, { remedy: "Turn it on again", onEdit: opts.onSwitch(true) }, `It was turned off, because nothing got through to it: ${why}. What waited is kept. `),
    deliveries,
  );
};
