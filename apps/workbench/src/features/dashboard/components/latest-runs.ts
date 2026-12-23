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
  const columns: ReadonlyArray<DataTableColumn<RunRow, Msg>> = [
    // No row is lower than a status with its step under it, so that a run that goes on or ends moves nothing below it.
    { ...title, render: (run) => h.div.class("@min-[44rem]/table:min-h-11").children(title.render(run)) },
    standing(),
    rubric,
    {
      id: "started",
      header: "Started",
      cellClass: "text-muted-foreground",
      render: ({ attempts, created_at: made, started_at: began = null }) => {
        // One whose history was cleaned up says only when it was made.
        const since = began ?? (attempts > 0 ? made : null);
        return since === null ? h.span.children("Queued ", FromNow(h, made, now)) : FromNow(h, since, now);
      },
    },
  ];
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
          columns,
        }),
  );
};
