/** What people were told of, one under another: what it is, since when, and where to look. */
import { BUILT_IN_FACTORIES, waitsForYou } from "@factorify/application/control-plane/schemas";
import { Html } from "effect/ui/html";
import { Folded } from "@wb/components/shared/folded";
import { PageLink } from "@wb/components/shared/page-link";
import { PageHeading } from "@wb/components/shared/page-title";
import { SettingsRow } from "@wb/components/shared/settings-section";
import { FromNow } from "@wb/components/shared/when";
import { Button } from "@wb/components/ui/button";
import { FOCUS, focusOn } from "@wb/lib/focus";
import { Icon } from "@wb/lib/icon";
import { AlertCircleIcon, InfoIcon } from "@wb/lib/icons";
import { factoryPage, runPage, type WorkbenchRouteValue } from "@wb/lib/routes";
import type { NotificationRow } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

/** One of them, to which the focus can go when what had it is gone. */
const Row = Html.ref("NotificationRow", "div");

/** The one beside this one that waits for a person as well: the next, or else the one before. */
export const besideIt = (notifications: ReadonlyArray<NotificationRow>, alertId: string): string | null => {
  const open = notifications.filter(waitsForYou);
  const at = open.findIndex(({ id }) => id === alertId);
  return (open[at + 1] ?? open[at - 1])?.id ?? null;
};

/** Puts the focus on the one that was beside what is dismissed now, and on the title of the page when that no longer waits either. */
export const focusBeside = (notifications: ReadonlyArray<NotificationRow>, beside: string | null) => {
  const next = notifications.find((notification) => notification.id === beside && waitsForYou(notification));
  return focusOn(next === undefined ? PageHeading : Row.at(next.id));
};

interface Options<Msg> {
  readonly notifications: ReadonlyArray<NotificationRow>;
  /** How many are in view. The others are folded away: a queue that fails all night would push everything else off the page. */
  readonly inView: number;
  readonly now: number | null;
  readonly busy: boolean;
  /** The factory whose page they are on, which needs no link to itself. */
  readonly on?: string;
  readonly onGo: (route: WorkbenchRouteValue) => Msg;
  readonly onDismiss: (alertId: string) => Msg;
}

const colourOf = (notification: NotificationRow): string =>
  !waitsForYou(notification) ? "text-muted-foreground" : notification.severity === "critical" ? "text-rose-400" : "text-amber-300";

const view = <Msg>(h: Html.H<Msg>, notification: NotificationRow, { busy, now, on, onDismiss, onGo }: Options<Msg>) => {
  const { created_at: since, detail, factory_id: factoryId, id, kind, run_id: runId, title } = notification;
  const isOpen = waitsForYou(notification);
  const links = [
    factoryId === null || factoryId === on || BUILT_IN_FACTORIES.includes(factoryId) ? null : PageLink(h, factoryPage(factoryId), onGo).key("factory").children("The factory"),
    runId === null ? null : PageLink(h, runPage(runId), onGo).key("run").children(kind.startsWith("supervisor") ? "What its supervisor did" : "The run"),
  ].filter((link) => link !== null);
  return SettingsRow(
    h,
    {
      title: [
        // In one piece, so that a long title does not leave the icon on a line of its own.
        h.span.class("min-w-0").children(
          Icon(h, isOpen ? AlertCircleIcon : InfoIcon, { class: cn("mr-1.5 inline size-4 align-text-bottom", colourOf(notification)) }),
          title,
          h.span.class("ml-1.5 text-xs font-normal text-muted-foreground").children(FromNow(h, since, now)),
        ),
      ],
      text: h.span.class("break-words whitespace-pre-line").children(detail),
      control: isOpen ? Button(h, { variant: "outline", size: "xs", props: { disabled: busy, focusableWhenDisabled: true }, onPress: onDismiss(id) }).children("Dismiss") : undefined,
    },
    links.length === 0 ? null : h.div.class("flex flex-wrap gap-x-4 gap-y-1 text-xs text-foreground").children(links),
  ).key(id).ref(Row.at(id)).attrs({ tabindex: "-1", "data-notification": id }).class(FOCUS);
};

export const NotificationRows = <Msg>(h: Html.H<Msg>, opts: Options<Msg>) => {
  const rows = opts.notifications.map((notification) => view(h, notification, opts));
  const more = rows.slice(opts.inView);
  return [
    ...rows.slice(0, opts.inView),
    more.length === 0 ? null : Folded(h, { words: `${more.length} more`, class: "*:first:mx-3 *:first:my-2.5 sm:*:first:mx-4" }, h.div.class("divide-y divide-border/50 border-t border-border/50").children(more)),
  ];
};
