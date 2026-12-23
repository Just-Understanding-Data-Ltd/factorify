/** How a conversation with an agent stands, at a glance. */
import type { Html } from "effect/ui/html";
import { Meter } from "@wb/components/ui/meter";
import { type ContextUse, type ConversationState, STATE_WORDS } from "@wb/lib/conversations";
import { type ClassOption, cn } from "@wb/lib/utils";

const DOTS: Readonly<Record<ConversationState, string>> = {
  working: "bg-sky-400 motion-safe:animate-pulse",
  waiting: "bg-amber-400",
  done: "bg-emerald-400",
  failed: "bg-rose-400",
  stopped: "bg-muted-foreground/60",
};

/** Whether the agent works, waits or is done: a dot, and the word for it. */
export const StateMark = <Msg>(h: Html.H<Msg>, state: ConversationState, options: ClassOption = {}) =>
  h.span
    .class(cn("inline-flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground", options.class))
    .attr("data-conversation-state", state)
    .children(h.span.class(cn("size-1.5 rounded-full", DOTS[state])).attr("aria-hidden", "true"), STATE_WORDS[state]);

/** How much of what the agent can keep in mind is used. Close to the end it sums up what came before. */
export const ContextMeter = <Msg>(h: Html.H<Msg>, use: ContextUse | null, options: ClassOption & { /** Needed when a view has several. */ readonly key?: string } = {}) => {
  const looks = cn("inline-flex shrink-0 items-center gap-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums", options.class);
  if (use === null) return h.span.class(looks).attr("title", "The agent did not say how much of its context it used").children("Context not known");
  const { percent, text } = use;
  if (percent === null) return h.span.class(looks).attr("title", "Context used").children(text);
  return h.span
    .class(looks)
    .attr("title", `Context used: ${text}`)
    .children(
      Meter(h, { key: options.key, label: "Context used", percent, text, class: "w-12 max-sm:w-8", tone: percent >= 90 ? "bg-rose-400" : percent >= 80 ? "bg-amber-400" : "bg-foreground/60" }),
      `${percent}%`,
    );
};
