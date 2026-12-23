/** A webhook in the list: which calls start a run, the address to call, what became of the calls, and what can be done with it. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { CopyField } from "@wb/components/ui/copy-field";
import type { MenuAction } from "@wb/components/ui/menu";
import { FactoryLine, ListRow, type RowControls, RowWarning } from "@wb/features/schedules/components/list-row";
import { addressAt, callsInWords, filterInWords, lastCallInWords, type Words } from "@wb/features/schedules/webhook-words";
import { Icon } from "@wb/lib/icon";
import { ChevronRightIcon, PencilIcon, SendIcon, TerminalIcon, Trash2Icon } from "@wb/lib/icons";
import type { WebhookTriggerView } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const ACTIONS = [
  { value: "test", label: "Send a test", icon: SendIcon },
  { value: "how", label: "How to call it", icon: TerminalIcon },
  { value: "edit", label: "Edit", icon: PencilIcon },
  { value: "delete", label: "Delete", icon: Trash2Icon, destructive: true },
] as const satisfies ReadonlyArray<MenuAction>;
type WebhookAction = (typeof ACTIONS)[number]["value"];

/** A sentence in which what another app sends is set in code. */
const Sentence = <Msg>(h: Html.H<Msg>, words: Words): ReadonlyArray<View.Input<Msg>> =>
  words.map((word) => (typeof word === "string" ? word : h.code.class("rounded bg-muted/60 px-1 py-px font-mono text-xs wrap-anywhere text-foreground").children(word.code)));

/** Opens and closes the last calls of it. */
const CallsToggle = <Msg>(h: Html.H<Msg>, { open, onToggle }: { readonly open: boolean; readonly onToggle: Msg }) =>
  Button(h, { variant: "link", class: "h-auto gap-0.5 border-0 p-0 text-xs font-normal text-muted-foreground hover:text-foreground" })
    .attr("aria-expanded", open ? "true" : "false")
    .on("click", () => onToggle)
    .children("Last calls", Icon(h, ChevronRightIcon, { class: cn("size-3.5 transition-transform", open && "rotate-90") }));

export const WebhookRow = <Msg, R = never>(
  h: Html.H<Msg>,
  opts: RowControls<Msg, WebhookAction> & {
    readonly webhook: WebhookTriggerView;
    readonly now: number;
    /** Where Factorify is reached, from this page. */
    readonly origin: string;
    /** What its factory is called, unless there is none any more. */
    readonly factoryName: string | undefined;
    /** The last calls, while they are shown. */
    readonly calls: View.Input<Msg, R>;
    readonly callsOpen: boolean;
    readonly onCalls: Msg;
  },
) => {
  const { webhook, now, origin, factoryName, calls, callsOpen, onCalls, ...controls } = opts;
  const { id, name, enabled, obstacle } = webhook;
  const { started, leftOut } = callsInWords(webhook);
  return ListRow(
    h,
    {
      ...controls,
      id,
      name,
      on: enabled,
      actions: ACTIONS,
      about: [
        h.p.class("text-sm text-muted-foreground").children(...Sentence(h, filterInWords(webhook.filterRules))),
        FactoryLine(h, name, factoryName ?? webhook.factoryId),
        CopyField(h, { key: `address of ${id}`, props: { id: `address-${id}`, label: `The address of ${name}`, text: addressAt(origin, webhook), inline: true } }),
      ],
      facts: [
        { ...lastCallInWords(webhook, now), quiet: !enabled || webhook.lastDeliveryAt === null },
        {
          text: started,
          quiet: webhook.matchedDeliveries === 0,
          ...(webhook.totalDeliveries === 0
            ? {}
            : { detail: h.span.class("flex flex-wrap items-baseline gap-x-2 @min-[46rem]/row:block").children(leftOut === undefined ? null : h.span.class("block").children(leftOut), CallsToggle(h, { open: callsOpen, onToggle: onCalls })) }),
        },
      ],
    },
    obstacle
      ? RowWarning(
          h,
          { stopped: true },
          `Every call is refused. ${obstacle}. `,
          Button(h, { variant: "link", class: "h-auto p-0 text-xs font-medium text-foreground underline" }).on("click", () => opts.onAction("edit")).children("Choose another factory"),
        )
      : null,
    calls,
  );
};
