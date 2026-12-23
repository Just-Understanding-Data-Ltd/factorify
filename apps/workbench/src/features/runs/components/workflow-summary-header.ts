import { isTerminalRunStatus, type WorkflowDetailViewConfig } from "@factorify/application/control-plane/schemas";
import { workflowKey } from "@factorify/sdk/protocol";
import type { Html } from "effect/ui/html";
import { CopyableId } from "@wb/components/shared/copyable-id";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Button } from "@wb/components/ui/button";
import { besideStatus, runFacts } from "@wb/features/runs/run-summary";
import { Icon } from "@wb/lib/icon";
import { ArrowLeftIcon, BadgeCheckIcon, BotIcon, ChevronRightIcon, RefreshCcwIcon, Settings2Icon, WavesIcon } from "@wb/lib/icons";
import type { WorkflowHierarchyData } from "@wb/lib/types";

/** What a run makes, how it stands, what else a person wants to know of it, and what can be done with it. */
export const WorkflowSummaryHeader = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly data: WorkflowHierarchyData;
    readonly onBack: Msg;
    readonly onRefresh: Msg;
    /** Null while the run waits for a review: that has a button of its own. */
    readonly onOpenReview: Msg | null;
    readonly onSelectBreadcrumb: (runId: string) => Msg;
    readonly onOpenAgentDrawer: (stageId: string, sessionId: string | null) => Msg;
    readonly onOpenSignalModal: Msg;
    readonly onOpenCustomizeView: Msg;
    readonly viewConfig: WorkflowDetailViewConfig;
  },
) => {
  const { run, breadcrumb, sessions, workflowRun } = opts.data;
  const { onOpenReview } = opts;
  const { actions, customMetadataFields } = opts.viewConfig;
  const primarySession = sessions.find((s) => s.stage_id === run.current_stage) ?? sessions[0] ?? null;
  // A run may be at several entries at once; its thread opens where its agent last was, if it had one.
  const agentStage = primarySession?.stage_id ?? null;
  const beside = besideStatus(opts.data);

  const crumb = (onClick: Msg) =>
    h.button
      .attr("type", "button")
      .class("inline-flex min-w-0 items-center gap-1 rounded-sm text-left outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring")
      .on("click", () => onClick);

  return h.header.class("space-y-4 border-b border-border/60 pb-4").children(
    h.div.class("flex flex-wrap items-center justify-between gap-x-4 gap-y-2").children(
      h.nav.attr("aria-label", "Where this run belongs").class("flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground").children(
        crumb(opts.onBack).children(Icon(h, ArrowLeftIcon, { class: "size-3.5 shrink-0" }), "Workflows"),
        breadcrumb.slice(0, -1).map((parent) =>
          h.span.key(parent.id).class("inline-flex min-w-0 items-center gap-1.5").children(
            Icon(h, ChevronRightIcon, { class: "size-3 shrink-0 opacity-50" }),
            crumb(opts.onSelectBreadcrumb(parent.id)).children(h.span.class("min-w-0 wrap-anywhere").children(parent.title || parent.id)),
          ),
        ),
      ),

      h.div.class("flex flex-wrap items-center gap-1.5").children(
        actions.agentThread && agentStage !== null
          ? Button(h, { variant: "outline", size: "xs" })
              .on("click", () => opts.onOpenAgentDrawer(agentStage, primarySession?.session_id ?? null))
              .children(Icon(h, BotIcon, { class: "size-3.5" }), "Agent conversations")
          : null,
        // Nothing can be sent to a run that is over, as every one from before workflows were code is.
        actions.sendSignal && workflowRun && !isTerminalRunStatus(run.status)
          ? Button(h, { variant: "outline", size: "xs" })
              .on("click", () => opts.onOpenSignalModal)
              .children(Icon(h, WavesIcon, { class: "size-3.5" }), "Send a signal")
          : null,
        actions.annotate && onOpenReview !== null
          ? Button(h, { variant: "outline", size: "xs" })
              .on("click", () => onOpenReview)
              .children(Icon(h, BadgeCheckIcon, { class: "size-3.5" }), "Review")
          : null,
        Button(h, { variant: "ghost", size: "icon-xs" })
          .attr("title", "Change what this page shows")
          .attr("aria-label", "Change what this page shows")
          .on("click", () => opts.onOpenCustomizeView)
          .children(Icon(h, Settings2Icon, { class: "size-3.5" })),
        Button(h, { variant: "ghost", size: "icon-xs" })
          .attr("title", "Refresh")
          .attr("aria-label", "Refresh")
          .on("click", () => opts.onRefresh)
          .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" })),
      ),
    ),

    h.div.class("space-y-2").children(
      h.h1.class("text-xl font-semibold tracking-tight wrap-anywhere").children(run.title || run.id),
      h.div.class("flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-sm").children(
        StatusBadge(h, run.status),
        beside === null ? null : h.p.class("min-w-0 text-muted-foreground wrap-anywhere").children(beside),
      ),
    ),

    h.dl.class("grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-[repeat(3,auto)] sm:justify-start sm:gap-x-10 xl:grid-cols-[repeat(6,auto)]").children(
      runFacts(opts.data, customMetadataFields).map(({ label, value, more, hint, isGood }) =>
        h.div.key(label).attr("title", hint).class("min-w-0 space-y-0.5").children(
          h.dt.class("text-xs text-muted-foreground").children(label),
          h.dd.class(`tabular-nums wrap-anywhere ${isGood ? "text-emerald-300" : ""}`).children(value),
          more === undefined ? null : h.dd.class("text-xs tabular-nums text-muted-foreground").children(more),
        ),
      ),
    ),

    h.div.class("flex flex-wrap items-center gap-x-5 gap-y-1").children(
      CopyableId(h, run.id, "Run"),
      CopyableId(h, run.factory_id, "Factory"),
      workflowRun ? CopyableId(h, workflowKey(workflowRun.workflow), "Workflow") : null,
      CopyableId(h, run.queue_id, "Queue"),
    ),
  );
};
