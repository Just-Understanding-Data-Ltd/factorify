/** What a reviewer presses on a page. Each is a view function: it keeps nothing itself, so what it changes is a message of the page's own. */
import type { Html } from "effect/ui/html";

const PRESSABLE = "rounded-lg border transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50";
export const LOOKS = {
  plain: "border-border bg-background hover:bg-muted",
  chosen: "border-primary bg-primary text-primary-foreground",
  good: "border-transparent bg-emerald-600 font-semibold text-white hover:bg-emerald-500",
  bad: "border-transparent bg-rose-600 font-semibold text-white hover:bg-rose-500",
  quiet: "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
} as const;

/** A button: `Press(h, { look: "good" }).on("click", Message.Kept()).children("Keep")`. */
export const Press = <M>(h: Html.H<M>, { look = "plain", disabled = false }: { readonly look?: keyof typeof LOOKS; readonly disabled?: boolean } = {}) =>
  h.button.attr("type", "button").disabled(disabled).class(`${PRESSABLE} ${LOOKS[look]} min-h-8 px-2.5 py-1 text-sm pointer-coarse:min-h-10 pointer-coarse:min-w-10`);

/** The key that does the same as a button, for its `children`. It is left out on a touch screen. */
export const KeyHint = <M>(h: Html.H<M>, key: string) => h.kbd.class("ml-1.5 text-xs opacity-60 pointer-coarse:hidden").children(key.toUpperCase());

/** A box to write a note in, under its label: add what becomes of it with `on("input", ...)`. */
export const NoteBox = <M>(h: Html.H<M>, note: string) =>
  h.textarea.attr("rows", "3").class("w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50").value(note);
export const Labelled = <M>(h: Html.H<M>, label: string) => h.label.class("block space-y-1").children(h.span.class("text-xs text-muted-foreground").children(label));

/** A titled part of the page: `Section(h, "The script").children(...)`. */
export const Section = <M>(h: Html.H<M>, title: string) =>
  h.section.class("space-y-2 rounded-xl border border-border bg-card p-3 text-sm text-card-foreground").children(h.h2.class("text-xs font-medium text-muted-foreground").children(title));

/** The list with `value` added, or taken out when it was in. */
export const toggled = <A>(list: ReadonlyArray<A>, value: A): ReadonlyArray<A> => (list.includes(value) ? list.filter((item) => item !== value) : [...list, value]);

/** Things to tick, such as the faults a film can have. `toggled` changes what is ticked. */
export const Ticks = <M>(
  h: Html.H<M>,
  options: { readonly label: string; readonly of: ReadonlyArray<string>; readonly ticked: ReadonlyArray<string>; readonly onToggle: (one: string) => M },
) =>
  h.div.class("flex flex-wrap gap-1.5").attrs({ role: "group", "aria-label": options.label }).children(
    options.of.map((one) => {
      const ticked = options.ticked.includes(one);
      return Press(h, { look: ticked ? "chosen" : "plain" }).key(one).attr("aria-pressed", `${ticked}`).on("click", () => options.onToggle(one)).children(one);
    }),
  );

/** A score from 1 to `of`. Picking the same one again takes it back. */
export const Score = <M>(h: Html.H<M>, options: { readonly label: string; readonly of: number; readonly score: number | null; readonly onPick: (score: number | null) => M }) =>
  h.div.class("flex items-center gap-1.5").attrs({ role: "group", "aria-label": options.label }).children(
    h.span.class("min-w-24 flex-1").children(options.label),
    Array.from({ length: options.of }, (_, index) => {
      const score = index + 1;
      const chosen = options.score === score;
      return Press(h, { look: chosen ? "chosen" : "plain" })
        .key(`${score}`)
        .attr("aria-pressed", `${chosen}`)
        .on("click", () => options.onPick(chosen ? null : score))
        .children(`${score}`);
    }),
  );
