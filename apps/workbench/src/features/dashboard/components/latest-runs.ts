import type { Html } from "effect/ui/html";
import { runColumns } from "@wb/components/shared/run-columns";
import { FromNow } from "@wb/components/shared/when";
import { type DataTableColumn, RowsTable } from "@wb/components/ui/data-table";
import { PageLink } from "@wb/features/dashboard/components/page-link";
import { Section } from "@wb/features/dashboard/components/section";
import { fmtNumber } from "@wb/lib/format";
import { WorkbenchRoute, type WorkbenchRouteValue } from "@wb/lib/routes";
import type { DashboardSnapshotData, RunRow } from "@wb/lib/types";

/** The runs that came last, and the way to all of them. */
export const LatestRuns = <Msg>(
  h: Html.H<Msg>,
  opts: Pick<DashboardSnapshotData, "factories" | "recentRuns"> & {
    /** How many runs there are in all. */
    readonly total: number;
    readonly now: number | null;
    readonly onGo: (route: WorkbenchRouteValue) => Msg;
  },
) => {
  const { factories, now, onGo, recentRuns: runs, total } = opts;
  const { rubric, standing, title } = runColumns(h, factories);
  const started: DataTableColumn<RunRow, Msg> = {
    id: "started",
    header: "Started",
    cellClass: "text-muted-foreground",
    render: ({ created_at: queued, started_at: began = null }) => (began === null ? h.span.children("Queued ", FromNow(h, queued, now)) : FromNow(h, began, now)),
  };
  const all = PageLink(h, WorkbenchRoute.Workflows({ search: {} }), onGo).class("text-xs text-muted-foreground");
  return Section(
    h,
    { title: "Latest runs", action: total > 0 && all.children(`All ${fmtNumber(total)} runs`) },
    runs.length === 0
      ? h.div.class("space-y-1 px-4 py-6 text-center text-xs text-muted-foreground").children(
          h.p.class("text-sm text-foreground").children("No runs yet"),
          h.p.children("A schedule starts runs by itself, at the times you set. ", PageLink(h, WorkbenchRoute.Schedules(), onGo).class("text-foreground underline").children("Set up a schedule")),
        )
      : RowsTable(h, {
          rows: runs,
          rowKey: ({ id }) => id,
          onRowClick: ({ id }) => onGo(WorkbenchRoute.WorkflowDetail({ params: { runId: id }, search: {} })),
          columns: [title, standing(), rubric, started],
        }),
  );
};
