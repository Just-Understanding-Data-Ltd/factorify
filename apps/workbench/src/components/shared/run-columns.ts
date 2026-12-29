import { counted } from "@factorify/application/control-plane/schemas";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { CopyIdButton } from "@wb/components/shared/copyable-id";
import { WorkspaceBadge } from "@wb/components/shared/factory-filter";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { DayAndTime, FromNow } from "@wb/components/shared/when";
import type { DataTableColumn } from "@wb/components/ui/data-table";
import { fmtNumber } from "@wb/lib/format";
import { currentStep, RUN_WAITING_FOR_HUMAN, statusWords, stepWords } from "@wb/lib/run-status";
import type { FactoryRow, RunRow } from "@wb/lib/types";
import { runHref } from "@wb/lib/routes";

/** What a factory is called, or its id while its name is not known. */
export const factoryName = (factories: ReadonlyArray<FactoryRow>, id: string): string => factories.find((factory) => factory.id === id)?.name ?? id;

/** What a run makes, as a link to it. */
export const RunLink = <Msg>(h: Html.H<Msg>, { id, title }: Pick<RunRow, "id" | "title">) =>
  h.a
    .attr("href", runHref(id))
    .class("rounded-sm text-[13px] font-medium text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring")
    .children(title || id);

/**
 * What a run makes, with a way to copy its id, and under it whose work it is: its factory, the workspace it belongs to
 * if it has one, and the arm it was made with.
 * It is as high as a status with its step under it, so that a run that goes on or ends moves none of the rows below it.
 */
export const RunTitle = <Msg>(
  h: Html.H<Msg>,
  run: Pick<RunRow, "id" | "title" | "factory_id" | "workspace_id">,
  factories: ReadonlyArray<FactoryRow>,
  { arm, below, link = RunLink(h, run) }: { readonly arm?: string | undefined; readonly below?: View.Content<Msg> | null; readonly link?: View.Content<Msg> } = {},
) =>
  h.div.class("@min-[44rem]/table:min-h-11").children(
    link,
    CopyIdButton(h, run.id),
    h.div.class("flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground").children(
      h.span.children(factoryName(factories, run.factory_id)),
      run.workspace_id ? WorkspaceBadge(h, run.workspace_id) : null,
      arm ? h.span.attr("title", "The arm it was made with").class("rounded-md bg-muted px-1.5 text-[11px] text-foreground/80 wrap-anywhere").children(arm) : null,
    ),
    below ?? null,
  );

/** How a run stands, and under it the step it is at, or what there is to do for one that waits for a person. */
const RunStanding = <Msg>(h: Html.H<Msg>, run: RunRow, review: View.Content<Msg> | null) => {
  const { status, usual_step_count: usual } = run;
  const step = status === "passed" || status === RUN_WAITING_FOR_HUMAN ? null : stepWords(run);
  return h.div.class("flex flex-wrap items-center gap-x-2 gap-y-1").children(
    StatusBadge(h, status),
    step && h.div.attr("title", usual ? `The last run that passed took ${counted(usual, "step")}` : undefined).class("w-full text-muted-foreground").children(step),
    status === RUN_WAITING_FOR_HUMAN ? review : null,
  );
};

/** When a worker took a run up. One whose history was cleaned up says only when it was made. */
const beganAt = ({ attempts, created_at: made, started_at: began = null }: RunRow): string | null => began ?? (attempts > 0 ? made : null);

/** The columns that more than one list of runs has. */
export const runColumns = <Msg>(h: Html.H<Msg>, factories: ReadonlyArray<FactoryRow> = []) => {
  const column = (col: DataTableColumn<RunRow, Msg>) => col;
  return {
    title: column({ id: "run", header: "Run", sortValue: (r) => r.title, render: (r) => RunTitle(h, r, factories) }),
    /** With `review`, what leads to the review of a run that waits for one. */
    standing: (review: (run: RunRow) => View.Content<Msg> | null = () => null) =>
      column({ id: "status", header: "Status", long: true, sortValue: (r) => statusWords(r.status), render: (r) => RunStanding(h, r, review(r)) }),
    status: column({ id: "status", header: "Status", sortValue: (r) => statusWords(r.status), render: (r) => StatusBadge(h, r.status) }),
    factory: column({ id: "factory", header: "Factory", sortValue: (r) => factoryName(factories, r.factory_id), render: (r) => factoryName(factories, r.factory_id) }),
    step: column({ id: "stage", header: "Step", sortValue: (r) => currentStep(r) ?? "", render: (r) => currentStep(r) }),
    rubric: column({
      id: "rubric",
      header: "Score",
      align: "right",
      sortValue: (r) => r.rubric_score,
      render: (r) => (r.rubric_score === null ? null : `${fmtNumber(r.rubric_score)}/100`),
    }),
    started: (now: number | null) =>
      column({
        id: "started",
        header: "Started",
        sortValue: (r) => beganAt(r) ?? r.created_at,
        cellClass: "text-muted-foreground",
        render: (r) => {
          const began = beganAt(r);
          return began === null ? h.span.children("Queued ", FromNow(h, r.created_at, now)) : FromNow(h, began, now);
        },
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
