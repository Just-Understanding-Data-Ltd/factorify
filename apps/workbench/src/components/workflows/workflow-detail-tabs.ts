import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import type { WorkflowViewTabId } from "@wb/domain/types";

export interface WorkflowTabItem {
  readonly id: WorkflowViewTabId;
  readonly label: string;
  readonly count?: number;
}

/**
 * Temporal-style underline tab bar with right-aligned collapsible panel toggles (Relationships & Pending Activities).
 */
export const WorkflowDetailTabBar = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly tabs: ReadonlyArray<WorkflowTabItem>;
    readonly activeTab: WorkflowViewTabId;
    readonly showRelationshipsToggle: boolean;
    readonly relationshipsExpanded: boolean;
    readonly childCount: number;
    readonly showPendingToggle: boolean;
    readonly pendingExpanded: boolean;
    readonly pendingCount: number;
    readonly onSelectTab: (tab: WorkflowViewTabId) => Msg;
    readonly onToggleRelationships: Msg;
    readonly onTogglePending: Msg;
  },
) =>
  h.div.class("flex flex-wrap items-center justify-between gap-2 border-b border-border/60").children(
    h.div.class("flex items-center gap-1 -mb-px overflow-x-auto").children(
      opts.tabs.map((t) => {
        const active = opts.activeTab === t.id;
        return h.button
          .key(t.id)
          .attr("type", "button")
          .attrs({ "data-workflow-tab": t.id })
          .class(
            active
              ? "inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-foreground border-b-2 border-sky-400 transition-colors whitespace-nowrap"
              : "inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground border-b-2 border-transparent transition-colors whitespace-nowrap",
          )
          .on("click", () => opts.onSelectTab(t.id))
          .children(
            t.label,
            t.count !== undefined
              ? Badge(h, {
                  variant: "secondary",
                  class: "h-4 px-1.5 font-mono text-[10px] bg-zinc-800/90 text-zinc-300",
                }).children(String(t.count))
              : null,
          );
      }),
    ),
    h.div.class("flex items-center gap-1.5 pb-1.5").children(
      opts.showRelationshipsToggle
        ? h.button
            .attr("type", "button")
            .class(
              opts.relationshipsExpanded
                ? "inline-flex items-center gap-1.5 rounded-md border border-sky-500/40 bg-sky-500/10 px-2 py-1 text-[11px] font-medium text-sky-300"
                : "inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-zinc-950/60 hover:bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground",
            )
            .on("click", () => opts.onToggleRelationships)
            .children(
              "Relationships",
              Badge(h, { variant: "secondary", class: "h-4 px-1 font-mono text-[10px]" }).children(
                String(opts.childCount),
              ),
            )
        : null,
      opts.showPendingToggle && opts.pendingCount > 0
        ? h.button
            .attr("type", "button")
            .class(
              opts.pendingExpanded
                ? "inline-flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-300"
                : "inline-flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/5 px-2 py-1 text-[11px] text-amber-300",
            )
            .on("click", () => opts.onTogglePending)
            .children(
              "Pending",
              Badge(h, {
                variant: "secondary",
                class: "h-4 px-1 font-mono text-[10px] bg-amber-500/20 text-amber-200",
              }).children(String(opts.pendingCount)),
            )
        : null,
    ),
  );
