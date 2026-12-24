import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { SettingsSection } from "@wb/components/shared/settings-section";

/** A part of the page under its name, which a screen reader can go to as well. */
export const Section = <Msg, R = never>(h: Html.H<Msg>, opts: { readonly title: string; readonly action?: View.Input<Msg> }, ...rows: ReadonlyArray<View.Input<Msg, R>>) =>
  SettingsSection(h, opts, ...rows).attr("aria-label", opts.title);

/** What a section says while there is nothing in it: what is missing, and what to do about that. */
export const SectionNote = <Msg>(h: Html.H<Msg>, title: string | null, ...text: ReadonlyArray<View.Input<Msg>>) =>
  h.div.class("space-y-1 px-4 py-6 text-center text-xs text-muted-foreground").children(
    title === null ? null : h.p.class("text-sm text-foreground").children(title),
    h.p.children(...text),
  );
