import type { Html } from "effect/ui/html";
import { CopyIdButton } from "@wb/components/shared/copyable-id";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { DayAndTime } from "@wb/components/shared/when";
import type { DataTableColumn } from "@wb/components/ui/data-table";
import { currentStep, statusWords } from "@wb/lib/run-status";
import type { FactoryRow, RunRow } from "@wb/lib/types";
import { runHref } from "@wb/lib/routes";

/** What a factory is called, or its id while its name is not known. */
export const factoryName = (factories: ReadonlyArray<FactoryRow>, id: string): string => factories.find((factory) => factory.id === id)?.name ?? id;

/** What a run makes, as a link to it, with a way to copy its id, and under it whose work it is. */
export const RunTitle = <Msg>(
  h: Html.H<Msg>,
  { factory_id: factoryId, id, title }: Pick<RunRow, "id" | "title" | "factory_id">,
  factories: ReadonlyArray<FactoryRow>,
) =>
  h.div.children(
    h.a
      .attr("href", runHref(id))
      .class("rounded-sm text-[13px] font-medium text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring")
      .children(title || id),
    CopyIdButton(h, id, "-my-1 ml-0.5 align-middle opacity-60 hover:opacity-100 focus-visible:opacity-100"),
    h.div.class("text-muted-foreground").children(factoryName(factories, factoryId)),
  );

/** The columns that more than one list of runs has. */
export const runColumns = <Msg>(h: Html.H<Msg>, factories: ReadonlyArray<FactoryRow> = []) => {
  const column = (col: DataTableColumn<RunRow, Msg>) => col;
  return {
    title: column({ id: "run", header: "Run", sortValue: (r) => r.title, render: (r) => RunTitle(h, r, factories) }),
    /** How a run stands, and under it the step it is at. */
    standing: column({
      id: "status",
      header: "Status",
      sortValue: (r) => statusWords(r.status),
      render: (r) => h.div.class("space-y-1").children(StatusBadge(h, r.status), h.div.class("text-muted-foreground").children(currentStep(r))),
    }),
    status: column({ id: "status", header: "Status", sortValue: (r) => statusWords(r.status), render: (r) => StatusBadge(h, r.status) }),
    factory: column({ id: "factory", header: "Factory", sortValue: (r) => factoryName(factories, r.factory_id), render: (r) => factoryName(factories, r.factory_id) }),
    step: column({ id: "stage", header: "Step", sortValue: (r) => currentStep(r) ?? "", render: (r) => currentStep(r) }),
    rubric: column({
      id: "rubric",
      header: "Score",
      align: "right",
      sortValue: (r) => r.rubric_score,
      render: (r) => (r.rubric_score === null ? null : `${r.rubric_score}/100`),
    }),
    updated: column({
      id: "updated",
      header: "Updated",
      sortValue: (r) => r.updated_at,
      cellClass: "text-muted-foreground",
      render: (r) => DayAndTime(h, r.updated_at),
    }),
  };
};
