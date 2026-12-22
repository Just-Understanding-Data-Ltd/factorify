import type { Html } from "effect/ui/html";
import { JsonViewer } from "@wb/components/shared/json-viewer";
import type { WorkflowHierarchyData } from "@wb/domain/types";
import { Icon } from "@wb/lib/icon";
import { ChevronDownIcon, ChevronRightIcon } from "@wb/lib/icons";

/**
 * Temporal-style compact collapsible "Input and Results" accordion bar.
 * Starts collapsed (38px single row) so Event History is immediately visible above the fold.
 */
export const WorkflowInputResultsPanel = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly data: WorkflowHierarchyData;
    readonly expanded: boolean;
    readonly onToggle: Msg;
  },
) => {
  const { run, workflowRun } = opts.data;
  const resultPayload = JSON.stringify(
    {
      status: run.status,
      ...(workflowRun ? {} : { currentStage: run.current_stage }),
      armId: run.arm_id,
      ...(run.rubric_score !== null ? { rubricScore: run.rubric_score } : {}),
      ...(run.human_verdict ? { humanVerdict: run.human_verdict } : {}),
      ...(run.final_artifact_uri ? { finalArtifactUri: run.final_artifact_uri } : {}),
      ...(run.final_artifact_sha256 ? { finalArtifactSha256: run.final_artifact_sha256 } : {}),
      ...(run.last_error ? { error: run.last_error } : {}),
    },
    null,
    2,
  );

  return h.div.class("rounded-lg border border-border/60 bg-zinc-950/70").children(
    h.button
      .attr("type", "button")
      .class("w-full h-9 px-3 flex items-center justify-between gap-2 text-left hover:bg-muted/30 transition-colors rounded-lg")
      .on("click", () => opts.onToggle)
      .children(
        h.span.class("inline-flex items-center gap-2 text-xs font-medium text-foreground").children(
          Icon(h, opts.expanded ? ChevronDownIcon : ChevronRightIcon, { class: "size-3.5 text-muted-foreground" }),
          "Input and Results",
        ),
        h.span.class("text-[11px] font-mono text-muted-foreground").children(
          opts.expanded ? "Hide JSON" : "Show Input & Final Result",
        ),
      ),

    opts.expanded
      ? h.div.class("grid grid-cols-1 lg:grid-cols-2 gap-3 p-3 border-t border-border/50").children(
          JsonViewer(h, "Input", run.manifest_json || "{}"),
          JsonViewer(h, run.status === "failed" ? "Failure" : "Result", resultPayload, {
            tone: run.status === "failed" ? "error" : "success",
          }),
        )
      : null,
  );
};
