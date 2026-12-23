/** What an agent did between its messages: quiet lines, each of which opens to show what came of it. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { CopyButton } from "@wb/components/shared/copy-button";
import { MarkdownText } from "@wb/components/shared/markdown";
import { type ChangedLine, detailOf, summaryOf, type WorkKind, type WorkState, type WorkStep } from "@wb/features/runs/agent-work";
import { fmtDuration } from "@wb/lib/format";
import { Icon, type IconData } from "@wb/lib/icon";
import {
  AlertCircleIcon, BotIcon, BrainIcon, ChevronRightIcon, EyeIcon, GlobeIcon, HammerIcon, InfoIcon, Minimize2Icon, SearchIcon, SquarePenIcon, TerminalIcon, WrenchIcon,
} from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const ICONS: Readonly<Record<WorkKind, IconData>> = {
  command: TerminalIcon,
  edit: SquarePenIcon,
  read: EyeIcon,
  search: SearchIcon,
  web: GlobeIcon,
  page: GlobeIcon,
  agent: BotIcon,
  tool: WrenchIcon,
  thought: BrainIcon,
};

/** How many steps of an opened group show before a person asks for the others. */
const SHOWN_AT_FIRST = 8;

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

/** As the timer of a watch: whole seconds, but for what took only a few. */
const spent = (ms: number) => (ms >= 10_000 && ms < 59_500 ? `${Math.round(ms / 1000)}s` : fmtDuration(ms));

/** What a person opened of the work, by the keys of its groups and steps. */
export interface OpenWork<Msg> {
  readonly isOpen: (key: string) => boolean;
  readonly toggle: (key: string) => Msg;
}

/** One line of work. Its words shimmer while it goes on. */
const Line = <Msg>(
  h: Html.H<Msg>,
  { icon, state, words, beside, after, open, onToggle }: {
    readonly icon: IconData;
    readonly state: WorkState;
    readonly words: string;
    readonly beside?: View.Content<Msg> | null;
    readonly after?: string | undefined;
    readonly open: boolean;
    readonly onToggle: () => Msg;
  },
) =>
  h.button
    .attrs({ type: "button", "aria-expanded": open ? "true" : "false", "data-work-state": state })
    .class(cn("group/line flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-0.5 text-left text-sm leading-relaxed text-muted-foreground transition-colors select-none hover:text-foreground/90", FOCUS))
    .on("click", onToggle)
    .children(
      h.span.class("flex size-6 shrink-0 items-center justify-center").children(Icon(h, icon, { class: cn("size-4", state === "failed" ? "text-destructive/70" : "opacity-70") })),
      h.span.class(cn("min-w-0 truncate", state === "live" && "thread-live")).children(words),
      beside,
      Icon(h, ChevronRightIcon, {
        class: cn("size-3 shrink-0 opacity-0 transition duration-200 group-hover/line:opacity-70 group-focus-visible/line:opacity-70 pointer-coarse:opacity-70", open && "rotate-90 opacity-70"),
      }),
      after === undefined
        ? null
        : h.span.class("ms-auto shrink-0 ps-2 text-xs tabular-nums opacity-0 transition-opacity duration-200 group-hover/line:opacity-80 group-focus-visible/line:opacity-80 pointer-coarse:opacity-80").children(after),
    );

const MONO = "font-mono text-[0.6875rem] leading-relaxed whitespace-pre-wrap wrap-anywhere";
const SCROLLS = "overflow-auto [scrollbar-width:thin]";

/** What was asked over what came of it. */
const Panel = <Msg>(h: Html.H<Msg>, { asked, command, output, state }: { readonly asked: View.Content<Msg>; /** The command, which can be copied. */ readonly command?: { readonly id: string; readonly text: string }; readonly output: string | null; readonly state: WorkState }) => {
  const nothing = state === "live" ? "Nothing came out of it yet." : "No output.";
  return h.div.class("ms-7 mt-0.5 mb-2 overflow-hidden rounded-lg border border-border bg-input/15 select-text").children(
    h.div.class("flex items-start gap-2 bg-foreground/[0.04] py-1.5 pr-1.5 pl-3").children(
      h.div.class(cn(SCROLLS, "max-h-40 min-w-0 flex-1 py-0.5")).children(asked),
      command === undefined ? null : CopyButton(h, { key: command.id, props: { text: command.text, label: "Copy command" } }),
    ),
    h.div.attrs({ role: "region", "aria-label": "Output" }).class("border-t border-border").children(
      output === null || output.trim() === ""
        ? h.p.class("px-3 py-2 text-xs text-muted-foreground italic").children(output === null ? "What came of it was not kept." : nothing)
        : h.pre.attr("tabindex", "0").class(cn(MONO, SCROLLS, "max-h-80 px-3 py-2 text-muted-foreground", FOCUS)).children(output),
    ),
  );
};

const LINE_LOOKS: Readonly<Record<ChangedLine["sign"], string>> = {
  " ": "text-muted-foreground",
  "+": "bg-emerald-400/10 text-emerald-200",
  "-": "bg-rose-400/10 text-rose-200",
};

const Changes = <Msg>(h: Html.H<Msg>, { path, lines, output, state }: { readonly path: string; readonly lines: ReadonlyArray<ChangedLine>; readonly output: string | null; readonly state: WorkState }) => {
  const name = path.split("/").at(-1) ?? "";
  return h.div.class("ms-7 mt-0.5 mb-2 overflow-hidden rounded-lg border border-border bg-input/15 select-text").children(
    h.div.class("truncate bg-foreground/[0.04] px-3 py-1.5 font-mono text-[0.6875rem]").attr("title", path).children(
      h.span.class("text-muted-foreground").children(path.slice(0, path.length - name.length)),
      h.span.class("text-foreground/90").children(name),
    ),
    h.div.attrs({ role: "region", "aria-label": "Changes", tabindex: "0" }).class(cn(SCROLLS, "max-h-80 border-t border-border py-1", FOCUS)).children(
      lines.map(({ sign, text }, index) =>
        h.div.key(String(index)).class(cn(MONO, "flex px-3", LINE_LOOKS[sign])).children(h.span.class("w-4 shrink-0 select-none").children(sign === "-" ? "\u2212" : sign), h.span.class("min-w-0 flex-1").children(text)),
      ),
    ),
    state === "failed" && output ? h.pre.class(cn(MONO, "border-t border-border px-3 py-2 text-destructive")).children(output) : null,
  );
};

const Detail = <Msg>(h: Html.H<Msg>, { item, state }: WorkStep) => {
  const detail = detailOf(item);
  switch (detail.kind) {
    case "thought":
      return h.div.attr("tabindex", "0").class(cn(SCROLLS, "ms-7 mb-1 max-h-96 rounded-md px-0.5 py-1 text-muted-foreground select-text [&_.markdown]:text-muted-foreground", FOCUS)).children(
        detail.text === "" ? h.p.class("text-xs italic").children("The agent kept this thought to itself.") : MarkdownText(h, { id: item.id, text: detail.text }),
      );
    case "command":
      return Panel(h, {
        asked: h.pre.class(cn(MONO, "text-foreground/85")).children(h.span.class("text-muted-foreground select-none").children("$ "), detail.command),
        command: { id: item.id, text: detail.command },
        output: detail.output,
        state,
      });
    case "change":
      return Changes(h, { ...detail, state });
    case "call":
      return Panel(h, {
        asked:
          detail.given.length === 0
            ? h.p.class("text-xs text-muted-foreground italic").children("It was given nothing.")
            : h.dl.class(cn(MONO, "space-y-0.5")).children(
                detail.given.map(({ name, value }) => h.div.key(name).children(h.dt.class("inline text-muted-foreground").children(`${name}: `), h.dd.class("inline text-foreground/85").children(value))),
              ),
        output: detail.output,
        state,
      });
  }
};

const Step = <Msg>(h: Html.H<Msg>, step: WorkStep, { isOpen, toggle }: OpenWork<Msg>) => {
  const { item, kind, state, line, ms, changed } = step;
  const open = isOpen(item.id);
  return h.div.key(item.id).attr("data-work-step", item.id).children(
    Line(h, {
      icon: state === "failed" ? AlertCircleIcon : ICONS[kind],
      state,
      words: line,
      beside:
        changed === null || changed.added + changed.removed === 0
          ? null
          : h.span.class("shrink-0 font-mono text-[0.6875rem] tabular-nums").children(
              h.span.class("text-emerald-300/90").children(`+${changed.added}`),
              h.span.class("ml-1 text-rose-300/90").children(`\u2212${changed.removed}`),
            ),
      after: ms === null || ms < 100 ? undefined : spent(ms),
      open,
      onToggle: () => toggle(item.id),
    }),
    open ? Detail(h, step) : null,
  );
};

/** Steps that nothing came between: a single one as it is, and several under one line that says what they were. */
export const Work = <Msg>(h: Html.H<Msg>, { id, steps, work }: { readonly id: string; readonly steps: ReadonlyArray<WorkStep>; readonly work: OpenWork<Msg> }) => {
  const [first, ...others] = steps;
  if (first === undefined) return null;
  if (others.length === 0) return h.div.class("pb-1.5").children(Step(h, first, work));

  const running = steps.filter(({ state }) => state === "live").at(-1);
  const failed = steps.filter(({ state }) => state === "failed").length;
  const kinds = new Set(steps.map(({ kind }) => kind).filter((kind) => kind !== "thought"));
  const [kind = "thought", ...more] = kinds;
  const open = work.isOpen(id);
  const showsAll = work.isOpen(`${id}:all`) || steps.length <= SHOWN_AT_FIRST + 1;
  const hidden = steps.length - SHOWN_AT_FIRST;
  return h.div.class("pb-1.5").attr("data-work-group", id).children(
    Line(h, {
      icon: running ? ICONS[running.kind] : more.length > 0 ? HammerIcon : ICONS[kind],
      state: running ? "live" : "done",
      words: running?.line ?? summaryOf(steps),
      beside: failed === 0 ? null : h.span.class("shrink-0 text-xs text-destructive/80").children(`${failed} failed`),
      open,
      onToggle: () => work.toggle(id),
    }),
    open
      ? h.div.class("flex min-w-0 flex-col ps-4").children(
          (showsAll ? steps : steps.slice(0, SHOWN_AT_FIRST)).map((step) => Step(h, step, work)),
          showsAll
            ? null
            : h.button
                .attr("type", "button")
                .class(cn("ms-7 w-fit rounded-md px-1 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground", FOCUS))
                .on("click", () => work.toggle(`${id}:all`))
                .children(`Show ${hidden} more`),
        )
      : null,
  );
};

/** An icon in the margin of the steps, and beside it what is said. */
const Aside = <Msg>(h: Html.H<Msg>, icon: IconData, looks = "opacity-70") => h.span.class("flex size-6 shrink-0 items-center justify-center").children(Icon(h, icon, { class: cn("size-4", looks) }));

/** What the agent does while there is no step or text to show for it. */
export const Thinking = <Msg>(h: Html.H<Msg>) =>
  h.div.class("flex min-h-7 items-center gap-1.5 px-0.5 pb-1.5 text-sm text-muted-foreground select-none").children(Aside(h, BrainIcon), h.span.class("thread-live").children("Thinking"));

export const Compacted = <Msg>(h: Html.H<Msg>) =>
  h.div
    .class("flex min-h-7 items-center gap-1.5 px-0.5 py-1 text-sm text-muted-foreground")
    .attr("title", "The agent summed up what came before, to make room for more.")
    .children(Aside(h, Minimize2Icon), "Context compacted");

/** What the control plane has to say about the conversation. */
export const Note = <Msg>(h: Html.H<Msg>, text: string) =>
  h.div.class("flex items-start gap-1.5 px-0.5 pb-4 text-sm leading-relaxed text-muted-foreground").children(Aside(h, InfoIcon), h.p.class("min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere").children(text));

export const TurnError = <Msg>(h: Html.H<Msg>, { title, text }: { readonly title: string; readonly text: string }) =>
  h.div.class("flex items-start gap-1.5 px-0.5 pb-4 text-sm leading-relaxed").attr("data-turn-error", "").children(
    Aside(h, AlertCircleIcon, "text-destructive"),
    h.div.class("min-w-0 flex-1").children(
      h.p.class("font-medium").children(title),
      text === "" ? null : h.p.class("whitespace-pre-wrap wrap-anywhere text-foreground/80").children(text),
    ),
  );

/** How long the agent worked on a turn, or has so far. What it did may be folded away under it. */
export const TurnTime = <Msg>(
  h: Html.H<Msg>,
  { state, ms, since, now, foldable, open, onToggle }: {
    readonly state: WorkState;
    readonly ms: number | null;
    readonly since: string;
    /** The time on the reader's clock, once it is known. */
    readonly now: number | null;
    readonly foldable: boolean;
    readonly open: boolean;
    readonly onToggle: () => Msg;
  },
) => {
  const seconds = now === null ? 0 : Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  const sofar = seconds < 1 ? "" : ` for ${seconds < 60 ? `${seconds}s` : fmtDuration(seconds * 1000)}`;
  const words = state === "live" ? `Working${sofar}` : `${state === "stopped" ? "Stopped after" : "Worked for"} ${spent(ms ?? 0)}`;
  const looks = "flex min-w-0 items-center gap-1 rounded-md px-1 text-sm leading-relaxed text-muted-foreground tabular-nums select-none";
  return h.div.class("mb-1.5 border-b border-border/60 pt-1 pb-2").attr("data-turn-state", state).children(
    foldable
      ? h.button
          .attrs({ type: "button", "aria-expanded": open ? "true" : "false" })
          .class(cn(looks, "cursor-pointer transition-colors hover:text-foreground", FOCUS))
          .on("click", onToggle)
          .children(words, Icon(h, ChevronRightIcon, { class: cn("size-3.5 shrink-0 transition-transform duration-200", open && "rotate-90") }))
      : h.p.class(looks).children(words),
  );
};
