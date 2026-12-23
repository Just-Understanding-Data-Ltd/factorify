/** The rows of the Workflows page: what each says of its run. */
import { counted } from "@factorify/application/control-plane/schemas";
import { Html } from "effect/ui/html";
import { runColumns, RunLink, RunTitle } from "@wb/components/shared/run-columns";
import { FromNow } from "@wb/components/shared/when";
import { ButtonLink } from "@wb/components/ui/button";
import type { DataTableColumn } from "@wb/components/ui/data-table";
import { fmtDuration, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BadgeCheckIcon } from "@wb/lib/icons";
import { plainClick, reviewHref, runHref } from "@wb/lib/routes";
import { workedMs } from "@wb/lib/run-status";
import type { BanditArmRow, FactoryRow, RunRow } from "@wb/lib/types";

/** The link that a run's row is opened by, which the arrow keys go to. */
export const RowLink = Html.ref("RowLink", "a");

interface RowsOf<Msg> {
  readonly factories: ReadonlyArray<FactoryRow>;
  /** Null while they are not read, and then a run's arm has no name yet. */
  readonly arms: ReadonlyArray<BanditArmRow> | null;
  /** The runs of the list, among which the one that made another is looked for. */
  readonly runs: ReadonlyArray<RunRow>;
  readonly now: number | null;
  readonly onOpen: (runId: string) => Msg;
  readonly onReview: (runId: string) => Msg;
}

/** When a worker took a run up. One whose history was cleaned up says only when it was made. */
const beganAt = ({ attempts, created_at: made, started_at: began = null }: RunRow): string | null => began ?? (attempts > 0 ? made : null);

export const workflowColumns = <Msg>(h: Html.H<Msg>, { arms, factories, now, onOpen, onReview, runs }: RowsOf<Msg>): ReadonlyArray<DataTableColumn<RunRow, Msg>> => {
  const { standing, title } = runColumns<Msg>(h, factories);
  const armOf = ({ arm_id: id }: RunRow) => (id === "default" || arms === null ? undefined : (arms.find((arm) => arm.id === id)?.slug ?? id));

  /** The runs that belong with this one: the one that made it, and those it made. */
  const family = ({ child_count: made, parent_run_id: parentId }: RunRow) =>
    parentId === null && made === 0
      ? null
      : h.div.class("text-muted-foreground").children(
          parentId === null
            ? null
            : h.div.children(
                "Made by ",
                h.a
                  .attr("href", runHref(parentId))
                  .class("rounded-sm underline decoration-muted-foreground/40 underline-offset-4 outline-none hover:text-foreground hover:decoration-current focus-visible:ring-2 focus-visible:ring-ring")
                  .on("click", plainClick(onOpen(parentId)), { preventDefault: true })
                  .children(runs.find(({ id }) => id === parentId)?.title ?? "another run"),
              ),
          made === 0 ? null : h.div.children(`Made ${counted(made, "other run")}`),
        );

  return [
    {
      ...title,
      // No row is lower than a status with its step under it, so that a run that goes on or ends moves none of the rows below it.
      render: (run) =>
        h.div.class("@min-[44rem]/table:min-h-11").children(RunTitle(h, run, factories, { arm: armOf(run), link: RunLink(h, run).ref(RowLink.at(run.id)), below: family(run) })),
    },
    standing((run) =>
      ButtonLink(h, { href: reviewHref(run.id), variant: "outline", size: "xs" })
        .on("click", plainClick(onReview(run.id)), { preventDefault: true })
        .children(Icon(h, BadgeCheckIcon), "Review it"),
    ),
    {
      id: "started",
      header: "Started",
      sortValue: (run) => beganAt(run) ?? run.created_at,
      cellClass: "text-muted-foreground",
      render: (run) => {
        const began = beganAt(run);
        return began === null ? h.span.children("Queued ", FromNow(h, run.created_at, now)) : FromNow(h, began, now);
      },
    },
    {
      id: "took",
      header: "Time taken",
      align: "right",
      sortValue: (run) => workedMs(run, now ?? 0),
      render: (run) => {
        const worked = workedMs(run, now ?? 0);
        const cost = run.cost_millicents;
        if (worked === null && cost === 0) return null;
        return h.div.children(
          worked === null ? null : h.div.attr("title", "How long it was worked on, without its waits").children(fmtDuration(worked), run.working_since ? " so far" : null),
          cost === 0 ? null : h.div.attr("title", "What it cost").class("text-muted-foreground").children(fmtUsd(cost)),
        );
      },
    },
  ];
};
