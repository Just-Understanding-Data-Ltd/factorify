import { workflowKey } from "@tx-agent-kit/sdk/protocol";
import type { Html } from "effect/ui/html";
import { CopyableId } from "@wb/components/shared/copyable-id";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { DEFAULT_WORKFLOW_VIEW, resolveDotPathFromJson } from "@wb/components/workflows/customize-workflow-view-modal";
import type { WorkflowDetailViewConfig, WorkflowHierarchyData } from "@wb/domain/types";
import { runDurationMs } from "@wb/domain/run-status";
import { fmtDateTime, fmtDuration, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import {
  ArrowLeftIcon,
  BotIcon,
  ChevronRightIcon,
  RefreshCcwIcon,
  Settings2Icon,
  SparklesIcon,
  WavesIcon,
} from "@wb/lib/icons";

/**
 * Streamlined Temporal-inspired Workflow Execution header.
 * Borderless top surface with breadcrumb, status + identity line, right-aligned actions,
 * and a single compact horizontal metadata strip so Event History starts immediately above the fold.
 */
export const WorkflowSummaryHeader = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly data: WorkflowHierarchyData;
    readonly onBack: Msg;
    readonly onRefresh: Msg;
    readonly onOpenAnnotate: Msg;
    readonly onSelectBreadcrumb: (runId: string) => Msg;
    readonly onOpenAgentDrawer: (stageId: string, sessionId: string | null) => Msg;
    readonly onOpenSignalModal: Msg;
    readonly onOpenCustomizeView: Msg;
    readonly onAddToBenchmark?: Msg;
    readonly viewConfig?: WorkflowDetailViewConfig;
  },
) => {
  const { run, breadcrumb, sessions } = opts.data;
  const waitingSignalsCount = (opts.data.signals ?? []).filter((s) => s.status === "waiting").length;
  const viewCfg = opts.viewConfig ?? opts.data.workflowViewConfig ?? DEFAULT_WORKFLOW_VIEW;
  const elapsedMs = runDurationMs(run);
  const primarySession = sessions.find((s) => s.stage_id === run.current_stage) ?? sessions[0] ?? null;

  const { workflowRun } = opts.data;
  // A run may be at several entries at once; its thread opens where its agent last was, if it had one.
  const agentStage = primarySession?.stage_id ?? null;

  const metaCell = (label: string, value: string, accentClass = "text-foreground") =>
    h.div.class("min-w-0").children(
      h.div.class("text-[10px] font-medium uppercase tracking-wider text-muted-foreground/75").children(label),
      h.div.class(`text-xs font-mono truncate mt-0.5 ${accentClass}`).children(value),
    );

  const { onAddToBenchmark } = opts;
  return h.header.class("border-b border-border/60 pb-3 space-y-2.5").children(
    // Row 1: Breadcrumb + Compact Action Cluster
    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
      h.div.class("flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground min-w-0").children(
        h.button
          .attr("type", "button")
          .class("inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors")
          .on("click", () => opts.onBack)
          .children(Icon(h, ArrowLeftIcon, { class: "size-3.5" }), "Workflows"),
        breadcrumb.length > 1
          ? breadcrumb.map((node, idx) =>
              h.span.key(node.id).class("inline-flex items-center gap-1").children(
                Icon(h, ChevronRightIcon, { class: "size-3 opacity-50" }),
                idx === breadcrumb.length - 1
                  ? h.span.class("font-mono text-foreground font-medium truncate max-w-[180px]").children(node.id)
                  : h.button
                      .attr("type", "button")
                      .class("font-mono text-sky-400 hover:underline truncate max-w-[140px]")
                      .on("click", () => opts.onSelectBreadcrumb(node.id))
                      .children(node.parent_stage_id ? `${node.id} (${node.parent_stage_id})` : node.id),
              ),
            )
          : h.span.class("inline-flex items-center gap-1").children(
              Icon(h, ChevronRightIcon, { class: "size-3 opacity-40" }),
              h.span.class("font-mono text-foreground/80 truncate max-w-[260px]").children(run.id),
            ),
      ),

      h.div.class("flex flex-wrap items-center gap-1.5").children(
        viewCfg.actions.agentThread && agentStage !== null
          ? Button(h, { variant: "default", size: "xs" })
              .on("click", () => opts.onOpenAgentDrawer(agentStage, primarySession?.session_id ?? null))
              .children(Icon(h, BotIcon, { class: "size-3.5" }), "Agent Thread")
          : null,
        // A run from before workflows were code is over: nothing can be sent to it.
        viewCfg.actions.sendSignal && workflowRun
          ? Button(h, { variant: "outline", size: "xs" })
              .on("click", () => opts.onOpenSignalModal)
              .children(
                Icon(h, WavesIcon, { class: "size-3.5" }),
                "Signal",
                waitingSignalsCount > 0
                  ? Badge(h, {
                      variant: "outline",
                      class: "ml-0.5 h-4 px-1 text-[10px] font-mono bg-amber-500/15 text-amber-300 border-amber-500/40",
                    }).children(String(waitingSignalsCount))
                  : null,
              )
          : null,
        viewCfg.actions.annotate
          ? Button(h, { variant: "outline", size: "xs" })
              .on("click", () => opts.onOpenAnnotate)
              .children(Icon(h, SparklesIcon, { class: "size-3.5" }), "Annotate")
          : null,
        onAddToBenchmark
          ? Button(h, { variant: "outline", size: "xs" })
              .on("click", () => onAddToBenchmark)
              .children("Benchmark")
          : null,
        Button(h, { variant: "ghost", size: "icon-xs" })
          .attr("title", "Customize workflow detail view")
          .attr("aria-label", "Customize workflow detail view")
          .on("click", () => opts.onOpenCustomizeView)
          .children(Icon(h, Settings2Icon, { class: "size-3.5" })),
        Button(h, { variant: "ghost", size: "icon-xs" })
          .attr("title", "Refresh workflow execution")
          .attr("aria-label", "Refresh workflow execution")
          .on("click", () => opts.onRefresh)
          .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" })),
      ),
    ),

    // Row 2: Execution Status + Workflow Title + Copyable IDs
    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
      h.div.class("flex flex-wrap items-center gap-2 min-w-0").children(
        StatusBadge(h, run.status),
        h.h1.class("text-base sm:text-lg font-semibold tracking-tight text-foreground truncate").children(
          run.title || run.id,
        ),
        run.depth > 0
          ? Badge(h, { variant: "outline", class: "text-[10px] font-mono h-5 text-violet-300 border-violet-500/35" }).children(
              `Child · depth ${run.depth}`,
            )
          : null,
      ),
      h.div.class("flex flex-wrap items-center gap-1.5").children(
        CopyableId(h, run.id, { label: "Run" }),
        CopyableId(h, run.factory_id, { label: "Factory" }),
      ),
    ),

    // Row 3: Compact Temporal-style Single-Band Execution Metadata Strip
    h.div.class("grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-x-5 gap-y-2 pt-1").children(
      metaCell("Start Time", fmtDateTime(run.created_at)),
      metaCell("Duration", fmtDuration(elapsedMs)),
      workflowRun ? metaCell("Workflow", workflowKey(workflowRun.workflow), "text-violet-300") : null,
      metaCell("Task Queue", run.queue_id || "default"),
      metaCell("Bandit Arm", run.arm_id || "default"),
      metaCell(
        "Rubric / Cost",
        `${run.rubric_score !== null ? `${run.rubric_score.toFixed(1)}/100` : "-"} · ${fmtUsd(run.cost_millicents)}`,
        run.rubric_score !== null && run.pass_threshold !== undefined && run.rubric_score >= run.pass_threshold ? "text-emerald-300" : "text-foreground",
      ),
      run.arm_reward == null ? null : metaCell("Arm Reward", run.arm_reward.toFixed(2)),
      ...viewCfg.customMetadataFields
        .flatMap((field) => {
          const val = resolveDotPathFromJson(run.manifest_json || "{}", field.jsonPath);
          return val === null ? [] : [metaCell(field.label, val)];
        }),
    ),
  );
};
