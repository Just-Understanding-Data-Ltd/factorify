import type { Html } from "effect/ui/html";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { TableCell, TableRow } from "@wb/components/ui/table";
import { FoldingPanel } from "@wb/features/runs/components/folding-panel";
import { HistoryTable } from "@wb/features/runs/components/history-table";
import { flattenChildWorkflows } from "@wb/features/runs/workflow-history";
import { fmtDateTime, fmtUsd } from "@wb/lib/format";
import type { ChildWorkflowNode } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

/** Not shown where the table has too little room for them. The page of the child run has them too. */
const ROOMY = "hidden @2xl:table-cell";
const WIDE = "hidden @4xl:table-cell";

/** The runs that a run started, each above the ones that it started itself. Nothing for a run that started none. */
export const ChildRuns = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly tree: ReadonlyArray<ChildWorkflowNode>;
    readonly open: boolean;
    readonly onToggle: Msg;
    readonly onOpenRun: (runId: string) => Msg;
  },
) => {
  const rows = flattenChildWorkflows(opts.tree);
  const [first] = rows;
  if (first === undefined) return null;

  const cell = (extra = "") => TableCell(h, { class: cn("text-xs tabular-nums", extra) });
  return FoldingPanel(
    h,
    { name: "Child runs", count: rows.length, open: opts.open, onToggle: opts.onToggle },
    HistoryTable(h, {
      class: "max-h-72 rounded-none border-t border-border/60 lg:max-h-72",
      columns: [{ name: "Run", class: "pl-4" }, "Status", { name: "Started by", class: ROOMY }, { name: "Cost", class: ROOMY }, { name: "Score", class: ROOMY }, { name: "Started", class: WIDE }],
      rows,
      idOf: ({ id }) => id,
      row: (run, { id }) =>
        TableRow(h, { class: "cursor-pointer" })
          .key(id)
          .on("click", () => opts.onOpenRun(id))
          .children(
            cell("pl-4 whitespace-normal").children(
              h.button
                .attr("type", "button")
                .class("rounded-sm text-left font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring")
                .style({ marginLeft: `${(run.depth - first.depth) * 1.25}rem` })
                .children(run.title || id),
            ),
            cell().children(StatusBadge(h, run.status)),
            cell(cn(ROOMY, "text-muted-foreground")).children(run.parent_stage_id ?? "-"),
            cell(ROOMY).children(fmtUsd(run.cost_millicents)),
            cell(ROOMY).children(run.rubric_score === null ? "-" : String(run.rubric_score)),
            cell(cn(WIDE, "text-muted-foreground")).children(fmtDateTime(run.created_at)),
          ),
    }),
  );
};
