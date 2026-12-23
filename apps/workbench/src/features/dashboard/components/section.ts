import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { SettingsSection } from "@wb/components/shared/settings-section";

/** A part of the page under its name, which a screen reader can go to as well. */
export const Section = <Msg, R = never>(h: Html.H<Msg>, opts: { readonly title: string; readonly action?: View.Input<Msg> }, ...rows: ReadonlyArray<View.Input<Msg, R>>) =>
  SettingsSection(h, opts, ...rows).attr("aria-label", opts.title);
