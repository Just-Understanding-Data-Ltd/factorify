/** A schedule in the list: what it starts and when, how it went last, what stands in its way, and what can be done with it. */
import { counted } from "@factorify/application/control-plane/schemas";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { ActionsMenu, type MenuAction } from "@wb/components/ui/menu";
import { Switch } from "@wb/components/ui/switch";
import { RunLink } from "@wb/features/schedules/components/run-link";
import { isStopped, lastInWords, nextOf, type Tone } from "@wb/features/schedules/schedule-row-words";
import { fmtFromNow } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { PencilIcon, PlayIcon, Trash2Icon, TriangleAlertIcon } from "@wb/lib/icons";
import { timingInWords, zoneInWords } from "@wb/lib/schedule-words";
import type { WorkflowScheduleRow } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const DOTS: Readonly<Record<Tone, string>> = {
  good: "bg-emerald-400",
  bad: "bg-rose-400",
  waits: "bg-amber-400",
  busy: "bg-sky-400",
  none: "bg-foreground/25",
};

const ACTIONS = [
  { value: "run", label: "Run now", icon: PlayIcon },
  { value: "edit", label: "Edit", icon: PencilIcon },
  { value: "delete", label: "Delete", icon: Trash2Icon, destructive: true },
] as const satisfies ReadonlyArray<MenuAction>;
type ScheduleAction = (typeof ACTIONS)[number]["value"];

/** The button behind which the actions of a schedule are, to which the focus returns from what they open. */
export const actionsId = (scheduleId: string): string => `actions-${scheduleId}`;

/** When it runs, in words where there are any for it, else as somebody wrote it. */
const Timing = <Msg>(h: Html.H<Msg>, { cron_expr, timezone, batch_size }: WorkflowScheduleRow) => {
  const each = batch_size > 1 ? `, ${counted(batch_size, "run")} each time` : "";
  const words = timingInWords(cron_expr, timezone);
  return h.p.class("text-sm text-muted-foreground").children(
    ...(words === undefined ? [h.code.class("font-mono text-xs text-foreground").children(cron_expr), `, ${zoneInWords(timezone)}${each}`] : [`${words}${each}`]),
  );
};

/** When it runs next and how it went last: under each other on a phone, side by side on a wider page, and columns on a wide one. */
const factClass = "col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm @min-[46rem]/schedule:col-span-1 @min-[46rem]/schedule:row-start-1 @min-[46rem]/schedule:block";
const detailClass = "text-xs text-muted-foreground";

const Obstacle = <Msg>(h: Html.H<Msg>, { schedule, now, onOpenRun, onEdit }: { readonly schedule: WorkflowScheduleRow; readonly now: number; readonly onOpenRun: (runId: string) => Msg; readonly onEdit: Msg }) => {
  const { obstacle, openRuns, skipped_runs: skipped } = schedule;
  if (!obstacle) return null;
  const stopped = isStopped(schedule);
  const run = obstacle.kind === "skipping" || obstacle.kind === "waiting" ? openRuns?.oldest : undefined;
  return h.div.class(cn("mt-2 flex items-start gap-2 text-xs leading-relaxed", stopped ? "text-red-300" : "text-amber-300")).children(
    Icon(h, TriangleAlertIcon, { class: "mt-0.5 size-3.5 shrink-0" }),
    h.p.class("min-w-0 wrap-anywhere").children(
      `${obstacle.message}.${obstacle.kind === "skipping" && skipped > 0 ? ` ${counted(skipped, "time")} so far.` : ""} `,
      run ? RunLink(h, { class: "font-medium text-foreground underline", runId: run.id, onOpen: onOpenRun(run.id) }).children(`Open that run, from ${fmtFromNow(run.created_at, now)}`) : null,
      stopped
        ? Button(h, { variant: "link", class: "h-auto p-0 text-xs font-medium text-foreground underline" }).on("click", () => onEdit).children(obstacle.kind === "timing" ? "Choose other times" : "Choose another factory")
        : null,
    ),
  );
};

export const ScheduleRow = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly schedule: WorkflowScheduleRow;
    readonly now: number;
    /** What its factory is called, unless there is none any more. */
    readonly factoryName: string | undefined;
    /** Something is being done with it. */
    readonly busy: boolean;
    readonly menuOpen: boolean;
    readonly onMenu: (open: boolean) => Msg;
    readonly onAction: (action: ScheduleAction) => Msg;
    readonly onSwitch: (on: boolean) => Msg;
    readonly onOpenRun: (runId: string) => Msg;
  },
) => {
  const { schedule, now, busy } = opts;
  const { id, name } = schedule;
  const next = nextOf(schedule, now);
  const last = lastInWords(schedule, now);
  const factory = opts.factoryName ?? schedule.factory_id;
  const on = schedule.status === "active";

  return h.li.key(id).class("@container/schedule px-3 py-3.5 sm:px-4").children(
    h.div
      .class(cn(
        "grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 @min-[40rem]/schedule:grid-cols-[minmax(0,3fr)_minmax(0,2fr)_auto]",
        "@min-[46rem]/schedule:grid-cols-[minmax(0,1fr)_12rem_14rem_auto] @min-[46rem]/schedule:items-center @min-[46rem]/schedule:gap-x-6",
      ))
      .children(
        h.div.class("min-w-0 space-y-0.5 @min-[40rem]/schedule:col-span-2 @min-[46rem]/schedule:col-span-1").children(
          h.h3.class("text-sm font-medium wrap-anywhere text-foreground").children(name),
          Timing(h, schedule),
          // Its name may say it already.
          name.toLowerCase().includes(factory.toLowerCase()) ? null : h.p.class(cn(detailClass, "wrap-anywhere")).children(factory),
        ),
        h.div.class("col-start-2 row-start-1 flex items-center gap-1 self-start @min-[40rem]/schedule:col-start-3 @min-[46rem]/schedule:col-start-4 @min-[46rem]/schedule:self-center").children(
          Switch(h, { label: name, checked: on, disabled: busy, onToggle: ({ checked }) => opts.onSwitch(checked) }),
          ActionsMenu(h, {
            id: actionsId(id),
            label: `Actions for ${name}`,
            open: opts.menuOpen,
            actions: ACTIONS.map((action) => ({ ...action, disabled: busy })),
            onOpen: opts.onMenu(true),
            onClose: opts.onMenu(false),
            onPick: ({ value }) => opts.onAction(ACTIONS.find((action) => action.value === value)?.value ?? "edit"),
          }),
        ),
        h.div.class(cn(factClass, "@min-[40rem]/schedule:col-span-1 @min-[46rem]/schedule:col-start-2")).children(
          h.div.class(on ? "text-foreground" : "text-muted-foreground").children(next.text),
          next.detail === undefined ? null : h.div.class(detailClass).children(next.detail),
        ),
        h.div.class(cn(factClass, "@min-[46rem]/schedule:col-start-3")).children(
          h.div.class("flex min-w-0 items-baseline gap-2").children(
            h.span.class(cn("size-1.5 shrink-0 -translate-y-px rounded-full", DOTS[last.tone])),
            last.runId === undefined
              ? h.span.class("text-muted-foreground").children(last.text)
              : RunLink(h, { class: "min-w-0", runId: last.runId, onOpen: opts.onOpenRun(last.runId) }).children(last.text),
          ),
          last.detail === undefined ? null : h.div.class(cn(detailClass, "@min-[46rem]/schedule:pl-3.5")).children(last.detail),
        ),
      ),
    Obstacle(h, { schedule, now, onOpenRun: opts.onOpenRun, onEdit: opts.onAction("edit") }),
  );
};
