/** What is true at this moment, whatever days the page shows: what runs and waits, and what needs a person. */
import { waitsForYou } from "@factorify/application/control-plane/schemas";
import type { Html } from "effect/ui/html";
import { SettingsRow } from "@wb/components/shared/settings-section";
import { FromNow } from "@wb/components/shared/when";
import { Button } from "@wb/components/ui/button";
import { Folded } from "@wb/features/dashboard/components/folded";
import { PageLink } from "@wb/features/dashboard/components/page-link";
import { Section } from "@wb/features/dashboard/components/section";
import { fmtNumber, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { AlertCircleIcon } from "@wb/lib/icons";
import { WorkbenchRoute, type WorkbenchRouteValue } from "@wb/lib/routes";
import type { DashboardSnapshotData } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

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
    said("queued", fmtNumber(queued), " queued", undefined, WorkbenchRoute.Queue({ search: { bucket: "queued" } })),
    said("waiting", fmtNumber(waiting), " waiting for you", waiting > 0 ? "bg-amber-400" : undefined, WorkbenchRoute.Annotate({ search: {} })),
    online === 0 ? said("workers", "No", " worker online", "bg-rose-400") : said("workers", `${online} of ${workers.length}`, " workers online"),
    enforced && cap !== null ? said("spend", fmtUsd(spendTodayMillicents), ` of today's ${fmtUsd(cap)} spent`) : null,
  );
};

/** How many alerts are in view. A queue that fails all night would push everything else off the page. */
const IN_VIEW = 3;

/** The alerts that nobody has dismissed, the newest first. It takes no room while there is none. */
export const Attention = <Msg>(
  h: Html.H<Msg>,
  { alerts, busy, now, onDismiss }: Pick<DashboardSnapshotData, "alerts"> & { readonly busy: boolean; readonly now: number | null; readonly onDismiss: (alertId: string) => Msg },
) => {
  const open = alerts.filter(waitsForYou);
  if (open.length === 0) return null;
  const rows = open.map(({ created_at: since, detail, id, severity, title }) =>
    SettingsRow(h, {
      title: [
        Icon(h, AlertCircleIcon, { class: cn("size-4 shrink-0", severity === "critical" ? "text-rose-400" : "text-amber-300") }),
        title,
        h.span.class("text-xs font-normal text-muted-foreground").children(FromNow(h, since, now)),
      ],
      text: h.span.class("break-words").children(detail),
      control: Button(h, { variant: "outline", size: "xs", props: { disabled: busy } }).on("click", () => onDismiss(id)).children("Dismiss"),
    }).key(id),
  );
  const more = rows.slice(IN_VIEW);
  return Section(
    h,
    { title: "Needs your attention" },
    ...rows.slice(0, IN_VIEW),
    more.length === 0 ? null : Folded(h, { words: `${more.length} more`, class: "*:first:mx-3 *:first:my-2.5 sm:*:first:mx-4" }, h.div.class("divide-y divide-border/50 border-t border-border/50").children(more)),
  );
};
