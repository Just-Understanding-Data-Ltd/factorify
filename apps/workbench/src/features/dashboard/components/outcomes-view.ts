/** What came of the runs in the days that the page shows: six figures with how they changed, and a chart of the runs and one of the scores. */
import type { Html } from "effect/ui/html";
import { LineChart } from "@wb/components/shared/line-chart";
import { SettingsGroup } from "@wb/components/shared/settings-section";
import { Skeleton } from "@wb/components/ui/skeleton";
import type { Figure, outcomesInWords } from "@wb/features/dashboard/outcomes";
import { cn } from "@wb/lib/utils";

const TONES = { good: "text-emerald-400", bad: "text-rose-400", plain: "text-muted-foreground" } as const;

const FiguresView = <Msg>(h: Html.H<Msg>, figures: ReadonlyArray<Figure>) => {
  const areHeldAgainst = figures.some(({ change }) => change !== null);
  return SettingsGroup(h, { class: "overflow-hidden" }).children(
    // The frame hides the outer lines, wherever the figures wrap.
    h.dl.class("-mt-px -ml-px grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6").children(
      figures.map(({ change, label, value }) =>
        h.div.key(label).class("min-w-0 border-t border-l border-border/50 px-4 py-3").children(
          h.dt.class("text-xs text-muted-foreground").children(label),
          h.dd.class("pt-1 text-2xl font-semibold tracking-tight text-foreground").children(value),
          areHeldAgainst ? h.dd.class("min-h-4 pt-0.5 text-xs", change ? TONES[change.tone] : null).children(change?.words) : null,
        ),
      ),
    ),
  );
};

const CHARTS = "grid grid-cols-1 gap-3 xl:grid-cols-2";

/** `isOld` while the numbers of other days are on their way. */
export const OutcomesView = <Msg>(h: Html.H<Msg>, { about, figures, runs, scores }: ReturnType<typeof outcomesInWords>, isOld: boolean) =>
  h.section
    .attrs({ "aria-label": runs.range, "aria-busy": isOld ? "true" : undefined })
    .class(cn("space-y-3 transition-opacity", isOld && "opacity-50"))
    .children(
      h.div.class("flex flex-wrap items-baseline gap-x-3 gap-y-0.5").children(
        h.h2.class("text-sm font-semibold text-foreground").children(runs.range),
        about && h.p.class("text-xs text-muted-foreground").children(about),
      ),
      FiguresView(h, figures),
      h.div.class(CHARTS).children(
        SettingsGroup(h, { class: "min-w-0 p-4" }).children(LineChart(h, { key: "runs", props: runs })),
        SettingsGroup(h, { class: "min-w-0 p-4" }).children(LineChart(h, { key: "scores", props: scores })),
      ),
    );

/** As high as what comes in its place. */
export const OutcomesLoading = <Msg>(h: Html.H<Msg>) =>
  h.div.attrs({ "aria-hidden": "true" }).class("space-y-3").children(
    Skeleton(h, { class: "h-5 w-40" }),
    Skeleton(h, { class: "h-61 w-full rounded-xl sm:h-41 xl:h-21" }),
    h.div.class(CHARTS).children(["runs", "scores"].map((chart) => Skeleton(h, { class: "h-72 w-full rounded-xl" }).key(chart))),
  );
