/** What is left of the limits of an agent's subscription, as a worker last heard from the agent. */
import type { Html } from "effect/ui/html";
import { Meter } from "@wb/components/ui/meter";
import { fmtDateTime, fmtDayAndTime, fmtFromNow } from "@wb/lib/format";
import type { ProviderCredentialView } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

type ProviderLimit = NonNullable<ProviderCredentialView["remaining"]>["limits"][number];

const MINUTE_MS = 60_000;

/** "Weekly", or "Opus, weekly" for one that only some models use up. */
const nameOf = ({ name, models }: ProviderLimit): string => (models ? `${models.label}, ${name.toLowerCase()}` : name);

const leftOf = ({ remainingPct }: ProviderLimit): string => (remainingPct > 0 ? `${Math.max(1, Math.round(remainingPct))}% left` : "Used up");

/** From here down a bar stands out. */
const LOW_PCT = 10;

/** How much would be left now if it were used evenly, in percent: as much as the part of its time that is still to come. */
const usedEvenly = ({ periodMinutes, resetsAt = "" }: ProviderLimit, now: number | null): number | null => {
  const share = (Date.parse(resetsAt) - (now ?? Number.NaN)) / (periodMinutes * MINUTE_MS);
  return share > 0 ? Math.min(1, share) * 100 : null;
};

/** A bar for each limit, with what is left of it and when it starts again. Null for an agent of which no limit is known. `now` is null until the page knows it. */
export const ProviderLimits = <Msg>(h: Html.H<Msg>, { displayName, remaining }: Pick<ProviderCredentialView, "displayName" | "remaining">, now: number | null) => {
  if (!remaining || remaining.limits.length === 0) return null;
  const { limits, reportedAt, isCurrent } = remaining;

  return h.div.class("@container/limits space-y-2 text-xs").children(
    h.ul.attr("aria-label", `Limits of ${displayName}`).class(cn("space-y-3 @min-[40rem]/limits:space-y-1.5", !isCurrent && "opacity-60")).children(
      limits.map((limit) => {
        const name = nameOf(limit);
        const even = usedEvenly(limit, now);
        const { resetsAt } = limit;
        return h.li
          .key(name)
          .class("grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 @min-[40rem]/limits:grid-cols-[10rem_4.5rem_minmax(0,1fr)_12rem]")
          .children(
            h.span.class("text-muted-foreground").children(name),
            h.span.class("text-right font-medium tabular-nums text-foreground").children(leftOf(limit)),
            h.div
              .class("relative col-span-2 flex h-3 items-center @min-[40rem]/limits:col-span-1")
              .attr("title", even === null ? leftOf(limit) : `Used evenly, ${Math.round(even)}% would be left now`)
              .children(
                Meter(h, { label: `${displayName}: ${name}`, percent: limit.remainingPct, text: leftOf(limit), tone: limit.remainingPct > LOW_PCT ? "bg-foreground/70" : "bg-amber-400" }),
                even === null
                  ? null
                  : h.span
                      .attrs({ "aria-hidden": "true", "data-used-evenly": "" })
                      .class("absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-full bg-foreground ring-2 ring-background")
                      .style({ left: `${even.toFixed(2)}%` }),
              ),
            resetsAt === undefined
              ? null
              : h.span
                  .class("col-span-2 text-muted-foreground @min-[40rem]/limits:col-span-1")
                  .children("Starts again ", h.time.attrs({ datetime: resetsAt, title: fmtDateTime(resetsAt) }).children(now === null ? fmtDateTime(resetsAt) : fmtDayAndTime(resetsAt, now))),
          );
      }),
    ),
    isCurrent
      ? null
      : h.p
          .class("text-muted-foreground")
          .children("Last heard of ", h.time.attrs({ datetime: reportedAt, title: fmtDateTime(reportedAt) }).children(now === null ? fmtDateTime(reportedAt) : fmtFromNow(reportedAt, now))),
  );
};
