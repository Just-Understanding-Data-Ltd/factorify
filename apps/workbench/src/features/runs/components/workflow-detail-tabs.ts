import type { WorkflowViewTabId } from "@factorify/application/control-plane/schemas";
import type { Html } from "effect/ui/html";
import { cn } from "@wb/lib/utils";

export interface WorkflowTabItem {
  readonly id: WorkflowViewTabId;
  readonly label: string;
  readonly count?: number;
}

/** The tabs of a run's page. */
export const WorkflowDetailTabBar = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly tabs: ReadonlyArray<WorkflowTabItem>;
    readonly activeTab: WorkflowViewTabId;
    readonly onSelectTab: (tab: WorkflowViewTabId) => Msg;
  },
) =>
  h.div.class("flex items-center gap-1 overflow-x-auto border-b border-border/60").children(
    opts.tabs.map((t) => {
      const active = opts.activeTab === t.id;
      return h.button
        .key(t.id)
        .attrs({ type: "button", "data-workflow-tab": t.id, ...(active ? { "aria-current": "true" } : {}) })
        .class(
          cn(
            "inline-flex items-center gap-1.5 rounded-t-md border-b-2 px-3 py-2 text-xs font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            active ? "border-sky-400 text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
          ),
        )
        .on("click", () => opts.onSelectTab(t.id))
        .children(t.label, t.count === undefined ? null : h.span.class("tabular-nums text-muted-foreground").children(` ${t.count}`));
    }),
  );
