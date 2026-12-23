import type { Html } from "effect/ui/html";
import type { WorkflowHierarchyData } from "@wb/lib/types";

/** Says where a run went another way than before, because its workflow was changed. Nothing for a run that did not. */
export const RunDivergedNotice = <Msg>(h: Html.H<Msg>, diverged: WorkflowHierarchyData["diverged"]) =>
  diverged === undefined
    ? null
    : h.div
        .attrs({ "data-run-diverged": "true", role: "status" })
        .class("rounded-lg border border-amber-500/35 bg-amber-950/15 px-3 py-2 text-xs text-foreground")
        .children(
          `The workflow was changed while this run was under way: it started "${diverged.name}" and did not ask for "${diverged.insteadOf}", which had finished. That work may have been done twice.`,
        );
