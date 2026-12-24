/** What is true at this moment, whatever days the page shows: what runs and waits, and what needs a person. */
import { waitsForYou } from "@factorify/application/control-plane/schemas";
import type { Html } from "effect/ui/html";
import { NotificationRows } from "@wb/components/shared/notification-rows";
import { PageLink } from "@wb/components/shared/page-link";
import { Section } from "@wb/components/shared/section";
import { fmtNumber, fmtUsd } from "@wb/lib/format";
import { WorkbenchRoute, type WorkbenchRouteValue } from "@wb/lib/routes";
import type { DashboardSnapshotData } from "@wb/lib/types";

export const RightNow = <Msg>(
  h: Html.H<Msg>,
  { analytics, config, onGo, spendTodayMillicents, workers }: Pick<DashboardSnapshotData, "analytics" | "config" | "spendTodayMillicents" | "workers"> & { readonly onGo: (route: WorkbenchRouteValue) => Msg },
) => {
  const { "human-approval": waiting = 0, "in-flight": running = 0, queued = 0 } = analytics.bucketCounts;
  const { dailyUtcMaxMillicents: cap, enforced } = config.spend;
  const online = workers.filter(({ status }) => status === "online").length;
  const said = (key: string, figure: string, words: string, dot?: string, route?: WorkbenchRouteValue) => {
    const both = [h.span.class("font-medium text-foreground").children(figure), words];
    return h.li.key(key).class("flex items-center gap-2").children(
      dot && h.span.class("size-1.5 shrink-0 rounded-full", dot),
      route === undefined ? h.span.children(both) : PageLink(h, route, onGo).children(both),
    );
  };
  return h.ul.attr("aria-label", "Right now").class("flex flex-wrap items-center gap-x-6 gap-y-1.5 text-sm text-muted-foreground").children(
    said("running", fmtNumber(running), " running", running > 0 ? "bg-sky-400" : undefined, WorkbenchRoute.Queue({ search: { bucket: "in-flight" } })),
    said("queued", fmtNumber(queued), " queued or waiting", undefined, WorkbenchRoute.Queue({ search: { bucket: "queued" } })),
    said("waiting", fmtNumber(waiting), " waiting for you", waiting > 0 ? "bg-amber-400" : undefined, WorkbenchRoute.Annotate({ search: {} })),
    online === 0 ? said("workers", "No", " worker online", "bg-rose-400") : said("workers", `${online} of ${workers.length}`, " workers online"),
    enforced && cap !== null ? said("spend", fmtUsd(spendTodayMillicents), ` of ${fmtUsd(cap)} spent today (UTC)`) : null,
  );
};

/** How many are in view, on a page that is about more. */
const IN_VIEW = 3;

/** What waits for a person to do something, the newest first. It takes no room while there is nothing. */
export const Attention = <Msg>(h: Html.H<Msg>, { notifications, ...opts }: Omit<Parameters<typeof NotificationRows<Msg>>[1], "inView">) => {
  const open = notifications.filter(waitsForYou);
  return open.length === 0
    ? null
    : Section(h, { title: "Needs your attention", action: PageLink(h, WorkbenchRoute.Notifications(), opts.onGo).class("text-xs text-muted-foreground").children("All notifications") }, ...NotificationRows(h, { ...opts, notifications: open, inView: IN_VIEW }));
};
