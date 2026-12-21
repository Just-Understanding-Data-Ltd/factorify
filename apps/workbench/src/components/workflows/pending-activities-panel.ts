import type { Html } from "effect/ui/html";
import { AttemptBadge, StatusBadge } from "@wb/components/shared/status-badge";
import { JsonViewer } from "@wb/components/shared/json-viewer";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import type { CompactActivityGroup } from "@wb/domain/workflow-history";
import { fmtShortTime } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BotIcon, ChevronDownIcon, ChevronRightIcon } from "@wb/lib/icons";

export const PendingActivitiesPanel = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly pending: ReadonlyArray<CompactActivityGroup>;
    readonly expanded: boolean;
    readonly onToggle: Msg;
    readonly onOpenAgent: (stageId: string, sessionId: string | null) => Msg;
  },
) => {
  if (opts.pending.length === 0) return null;

  return Card(h, { size: "sm", class: "bg-sky-950/15 border-sky-500/30" }).children(
    CardHeader(h, { class: "py-2" }).children(
      h.button
        .attr("type", "button")
        .class("flex items-center gap-2 text-left")
        .on("click", () => opts.onToggle)
        .children(
          Icon(h, opts.expanded ? ChevronDownIcon : ChevronRightIcon, { class: "size-4 text-sky-300" }),
          CardTitle(h, { class: "text-sm font-medium flex items-center gap-2 text-sky-100" }).children(
            "Pending Activities",
            Badge(h, { variant: "secondary", class: "bg-sky-500/20 text-sky-200 font-mono text-[10px]" }).children(
              String(opts.pending.length),
            ),
          ),
        ),
    ),
    opts.expanded
      ? CardContent(h, { class: "space-y-2.5 pt-1" }).children(
          opts.pending.map((act) =>
            h.div.key(act.id).class("rounded-lg border border-border/70 bg-zinc-950/80 p-3 space-y-2").children(
              h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                h.div.class("flex flex-wrap items-center gap-2").children(
                  StatusBadge(h, act.status),
                  h.span.class("font-mono text-xs font-medium text-foreground").children(act.name),
                  Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(act.stageId),
                  AttemptBadge(h, act.attempt, act.totalAttempts),
                  act.workerId
                    ? h.span.class("font-mono text-[11px] text-muted-foreground").children(`worker: ${act.workerId}`)
                    : null,
                ),
                h.div.class("flex items-center gap-2").children(
                  h.span.class("font-mono text-[11px] text-muted-foreground").children(
                    `scheduled ${fmtShortTime(act.startedAt)}`,
                  ),
                  Button(h, { variant: "outline", size: "xs" })
                    .on("click", () => opts.onOpenAgent(act.stageId, act.sessionId))
                    .children(Icon(h, BotIcon, { class: "size-3" }), "Steer / Resume"),
                ),
              ),
              act.failureJson ? JsonViewer(h, "Last Failure", act.failureJson, { tone: "error" }) : null,
            ),
          ),
        )
      : null,
  );
};
