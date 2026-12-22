import type { Html } from "effect/ui/html";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import type { DataTableColumn } from "@wb/components/ui/data-table";
import { currentStep } from "@wb/domain/run-status";
import type { RunRow } from "@wb/domain/types";
import { fmtShortTime } from "@wb/lib/format";

/** The columns that more than one list of runs has. */
export const runColumns = <Msg>(h: Html.H<Msg>) => {
  const column = (col: DataTableColumn<RunRow, Msg>) => col;
  return {
    status: column({ id: "status", header: "Status", sortValue: (r) => r.status, render: (r) => StatusBadge(h, r.status) }),
    factory: column({
      id: "factory",
      header: "Factory",
      sortValue: (r) => r.factory_id,
      render: (r) => Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(r.factory_id),
    }),
    step: column({
      id: "stage",
      header: "Step",
      sortValue: (r) => currentStep(r) ?? "",
      cellClass: "font-mono text-xs",
      render: (r) => currentStep(r) ?? "-",
    }),
    rubric: column({
      id: "rubric",
      header: "Rubric",
      sortValue: (r) => r.rubric_score ?? -1,
      cellClass: "font-mono text-xs",
      render: (r) => (r.rubric_score !== null ? `${r.rubric_score}/100` : "-"),
    }),
    updated: column({
      id: "updated",
      header: "Updated",
      sortValue: (r) => r.updated_at,
      cellClass: "font-mono text-xs text-muted-foreground",
      render: (r) => fmtShortTime(r.updated_at),
    }),
  };
};
