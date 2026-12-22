import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import { cn } from "@wb/lib/utils";

const STATUS_STYLE: Readonly<Record<string, string>> = {
  passed: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  completed: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  ok: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  online: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  active: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  good: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  running: "bg-sky-500/15 text-sky-300 border-sky-500/30",
  in_progress: "bg-sky-500/15 text-sky-300 border-sky-500/30",
  scheduled: "bg-sky-500/15 text-sky-300 border-sky-500/30",
  queued: "bg-zinc-500/20 text-zinc-200 border-zinc-500/30",
  awaiting_approval: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  "waiting-human-review": "bg-amber-500/15 text-amber-300 border-amber-500/30",
  waiting: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  paused: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  draining: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  "sent back": "bg-amber-500/15 text-amber-300 border-amber-500/30",
  failed: "bg-rose-500/15 text-rose-300 border-rose-500/30",
  rejected: "bg-rose-500/15 text-rose-300 border-rose-500/30",
  bad: "bg-rose-500/15 text-rose-300 border-rose-500/30",
  offline: "bg-rose-500/15 text-rose-300 border-rose-500/30",
  timed_out: "bg-rose-500/15 text-rose-300 border-rose-500/30",
};

export const StatusBadge = <Msg>(
  h: Html.H<Msg>,
  status: string,
  extraClass?: string,
) =>
  Badge(h, {
    variant: "outline",
    class: cn(
      "font-mono text-[11px] capitalize",
      STATUS_STYLE[status.toLowerCase()] ?? "bg-zinc-800 text-zinc-300 border-zinc-700",
      extraClass,
    ),
  }).children(status.replace(/_/g, " "));

export const AttemptBadge = <Msg>(h: Html.H<Msg>, attempt: number, total?: number) =>
  Badge(h, {
    variant: "outline",
    class: cn(
      "font-mono text-[10px]",
      attempt > 1
        ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
        : "bg-zinc-800/80 text-zinc-300 border-zinc-700",
    ),
  }).children(total && total > 1 ? `attempt ${attempt}/${total}` : `attempt ${attempt}`);
