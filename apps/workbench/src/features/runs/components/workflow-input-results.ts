import type { Html } from "effect/ui/html";
import { FoldingPanel } from "@wb/features/runs/components/folding-panel";
import { JsonViewer } from "@wb/features/runs/components/json-viewer";
import type { WorkflowHierarchyData } from "@wb/lib/types";

/** What a run was given and what came of it. One line until it is opened, so the history stays in view. */
export const WorkflowInputResultsPanel = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly data: WorkflowHierarchyData;
    readonly expanded: boolean;
    readonly onToggle: Msg;
  },
) => {
  const { run } = opts.data;
  const resultPayload = JSON.stringify(
    {
      status: run.status,
      armId: run.counted_arm_id ?? run.arm_id,
      ...(run.rubric_score !== null ? { rubricScore: run.rubric_score } : {}),
      ...(run.human_verdict ? { humanVerdict: run.human_verdict } : {}),
      ...(run.final_artifact_uri ? { finalArtifactUri: run.final_artifact_uri } : {}),
      ...(run.final_artifact_sha256 ? { finalArtifactSha256: run.final_artifact_sha256 } : {}),
      ...(run.last_error ? { error: run.last_error } : {}),
    },
    null,
    2,
  );

  return FoldingPanel(
    h,
    { name: "Input and result", open: opts.expanded, onToggle: opts.onToggle },
    h.div.class("grid grid-cols-1 gap-3 border-t border-border/60 p-3 lg:grid-cols-2").children(
      JsonViewer(h, "Input", run.manifest_json || "{}"),
      JsonViewer(h, run.status === "failed" ? "Failure" : "Result", resultPayload, {
        tone: run.status === "failed" ? "error" : "success",
      }),
    ),
  );
};
