/** What a page of settings is made of: titled groups of rows, each a name with what it is for and what sets it. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { type ClassOption, cn } from "@wb/lib/utils";

/** Rows under one another in one frame. */
export const SettingsGroup = <Msg>(h: Html.H<Msg>, options: ClassOption = {}) =>
  h.div.class(cn("rounded-xl border border-border/60 bg-card/40 *:not-first:border-t *:not-first:border-border/50", options.class));

/** A group with its name over it, and what can be done with all of it beside the name. */
export const SettingsSection = <Msg, R = never>(
  h: Html.H<Msg>,
  opts: { readonly title: View.Input<Msg>; readonly text?: View.Input<Msg>; readonly action?: View.Input<Msg> },
  ...rows: ReadonlyArray<View.Input<Msg, R>>
) =>
  h.section.class("space-y-2").children(
    h.div.class("flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-1").children(
      h.h2.class("flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground").children(opts.title),
      opts.action ? h.div.class("flex flex-wrap items-center gap-2").children(opts.action) : null,
      opts.text ? h.p.class("w-full text-xs leading-relaxed text-pretty text-muted-foreground").children(opts.text) : null,
    ),
    SettingsGroup(h).children(...rows),
  );

/** One thing that can be set: its name, what it is for, and beside them (below them on a narrow page) its control. */
export const SettingsRow = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly title: View.Input<Msg>;
    readonly text?: View.Input<Msg>;
    readonly control?: View.Input<Msg>;
    /** For a control such as a switch, which has room beside the text on a narrow page too. */
    readonly isSmall?: boolean;
  },
  ...below: ReadonlyArray<View.Input<Msg>>
) =>
  h.div.class("@container/settings-row space-y-3 px-3 py-3 sm:px-4").children(
    h.div
      .class(
        opts.isSmall
          ? "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 @min-[32rem]/settings-row:gap-8"
          : "flex flex-col gap-3 @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-8",
      )
      .children(
        h.div.class("min-w-0 space-y-1").children(
          h.h3.class("flex min-h-5 flex-wrap items-center gap-1.5 text-sm font-medium text-foreground").children(opts.title),
          opts.text ? h.p.class("text-xs leading-relaxed text-pretty text-muted-foreground").children(opts.text) : null,
        ),
        opts.control ? h.div.class("flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end").children(opts.control) : null,
      ),
    ...below,
  );
