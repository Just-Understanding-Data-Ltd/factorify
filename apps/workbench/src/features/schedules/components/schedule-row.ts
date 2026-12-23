/** A schedule in the list: what it starts and when, how it went last, what stands in its way, and what can be done with it. */
import { counted } from "@factorify/application/control-plane/schemas";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import type { MenuAction } from "@wb/components/ui/menu";
import { FactoryLine, ListRow, type RowControls, RowWarning } from "@wb/features/schedules/components/list-row";
import { RunLink } from "@wb/features/schedules/components/run-link";
import { isStopped, lastInWords, nextOf, type Tone } from "@wb/features/schedules/schedule-row-words";
import { fmtFromNow } from "@wb/lib/format";
import { PencilIcon, PlayIcon, Trash2Icon } from "@wb/lib/icons";
import { timingInWords, zoneInWords } from "@wb/lib/schedule-words";
import type { WorkflowScheduleRow } from "@wb/lib/types";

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

/** When it runs, in words where there are any for it, else as somebody wrote it. */
const Timing = <Msg>(h: Html.H<Msg>, { cron_expr, timezone, batch_size }: WorkflowScheduleRow) => {
  const each = batch_size > 1 ? `, ${counted(batch_size, "run")} each time` : "";
  const words = timingInWords(cron_expr, timezone);
  return h.p.class("text-sm text-muted-foreground").children(
    ...(words === undefined ? [h.code.class("font-mono text-xs text-foreground").children(cron_expr), `, ${zoneInWords(timezone)}${each}`] : [`${words}${each}`]),
  );
};

const Obstacle = <Msg>(h: Html.H<Msg>, { schedule, now, onOpenRun, onEdit }: { readonly schedule: WorkflowScheduleRow; readonly now: number; readonly onOpenRun: (runId: string) => Msg; readonly onEdit: Msg }) => {
  const { obstacle, openRuns, skipped_runs: skipped } = schedule;
  if (!obstacle) return null;
  const stopped = isStopped(schedule);
  const run = obstacle.kind === "skipping" || obstacle.kind === "waiting" ? openRuns?.oldest : undefined;
  return RowWarning(
    h,
    { stopped },
    `${obstacle.message}.${obstacle.kind === "skipping" && skipped > 0 ? ` ${counted(skipped, "time")} so far.` : ""} `,
    run ? RunLink(h, { class: "font-medium text-foreground underline", runId: run.id, onOpen: onOpenRun(run.id) }).children(`Open that run, from ${fmtFromNow(run.created_at, now)}`) : null,
    stopped
      ? Button(h, { variant: "link", class: "h-auto p-0 text-xs font-medium text-foreground underline" }).on("click", () => onEdit).children(obstacle.kind === "timing" ? "Choose other times" : "Choose another factory")
      : null,
  );
};

export const ScheduleRow = <Msg>(
  h: Html.H<Msg>,
  opts: RowControls<Msg, ScheduleAction> & {
    readonly schedule: WorkflowScheduleRow;
    readonly now: number;
    /** What its factory is called, unless there is none any more. */
    readonly factoryName: string | undefined;
    readonly onOpenRun: (runId: string) => Msg;
  },
) => {
  const { schedule, now, factoryName, onOpenRun, ...controls } = opts;
  const { id, name } = schedule;
  const next = nextOf(schedule, now);
  const last = lastInWords(schedule, now);
  const on = schedule.status === "active";
  return ListRow(
    h,
    {
      ...controls,
      id,
      name,
      on,
      actions: ACTIONS,
      about: [Timing(h, schedule), FactoryLine(h, name, factoryName ?? schedule.factory_id)],
      facts: [
        { ...next, quiet: !on },
        {
          dot: DOTS[last.tone],
          text: last.runId === undefined ? h.span.class("text-muted-foreground").children(last.text) : RunLink(h, { class: "min-w-0", runId: last.runId, onOpen: onOpenRun(last.runId) }).children(last.text),
          ...(last.detail === undefined ? {} : { detail: last.detail }),
        },
      ],
    },
    Obstacle(h, { schedule, now, onOpenRun, onEdit: opts.onAction("edit") }),
  );
};
