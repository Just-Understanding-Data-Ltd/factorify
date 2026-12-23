import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import { statusWords } from "@wb/lib/run-status";
import { cn } from "@wb/lib/utils";

const GOOD = "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
const BUSY = "bg-sky-500/15 text-sky-300 border-sky-500/30";
const IDLE = "bg-zinc-500/20 text-zinc-200 border-zinc-500/30";
const WAITS = "bg-amber-500/15 text-amber-300 border-amber-500/30";
const BAD = "bg-rose-500/15 text-rose-300 border-rose-500/30";

const STATUS_STYLE: Readonly<Record<string, string>> = {
  passed: GOOD,
  completed: GOOD,
  consumed: GOOD,
  ok: GOOD,
  online: GOOD,
  active: GOOD,
  approved: GOOD,
  running: BUSY,
  in_progress: BUSY,
  scheduled: BUSY,
  delivered: BUSY,
  queued: IDLE,
  sleeping: IDLE,
  awaiting_approval: WAITS,
  "waiting-human-review": WAITS,
  waiting: WAITS,
  paused: WAITS,
  draining: WAITS,
  "sent back": WAITS,
  failed: BAD,
  rejected: BAD,
  offline: BAD,
  timed_out: BAD,
  refused: BAD,
};

/** How something stands, in words and a colour. */
export const StatusBadge = <Msg>(
  h: Html.H<Msg>,
  status: string,
  extraClass?: string,
) =>
  Badge(h, {
    variant: "outline",
    class: cn(
      "text-[11px]",
      STATUS_STYLE[status.toLowerCase()] ?? "bg-zinc-800 text-zinc-300 border-zinc-700",
      extraClass,
    ),
  }).children(h.span.class("block first-letter:uppercase").children(statusWords(status)));

export const AttemptBadge = <Msg>(h: Html.H<Msg>, attempt: number, total?: number) =>
  Badge(h, {
    variant: "outline",
    class: cn(
      "text-[11px]",
      attempt > 1
        ? WAITS
        : "bg-zinc-800/80 text-zinc-300 border-zinc-700",
    ),
  }).children(total && total > 1 ? `attempt ${attempt}/${total}` : `attempt ${attempt}`);
