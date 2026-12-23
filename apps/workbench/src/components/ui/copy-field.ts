/** A text to take elsewhere, such as an address or a command: the whole of it in view, with a button that copies it. */
import { Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { fieldHintClass, fieldLabelClass } from "@wb/components/ui/labelled-field";
import { copies } from "@wb/lib/clipboard";
import { Icon } from "@wb/lib/icon";
import { CheckIcon, CopyIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const Message = UiSchema.TaggedEnum({ Pressed: {}, Copied: {}, Refused: {}, Rested: {} });

const CopyShown = Command.make("CopyShown", { args: { id: Schema.String, text: Schema.String } }, ({ id, text }) =>
  copies(text, id).pipe(Effect.map((copied) => (copied ? Message.Copied() : Message.Refused()))),
);

const Rest = Command.make("Rest", { mode: "switch" }, () => Effect.sleep("2 seconds").pipe(Effect.as(Message.Rested())));

export const CopyField = Html.component({
  name: "CopyField",
  props: Schema.Struct({
    /** The id of the element that shows the text. */
    id: Schema.String,
    /** What it is, such as "Address". */
    label: Schema.String,
    text: Schema.String,
    hint: Schema.optionalKey(Schema.String),
    /** In a line of its own among other text, without the label in view. */
    inline: Schema.optionalKey(Schema.Boolean),
  }),
  model: Schema.Struct({ state: Schema.Literals(["idle", "copied", "refused"]) }),
  message: Message,
}).make({
  init: () => ({ state: "idle" }),
  update: {
    Pressed: ($) => $.run(CopyShown.make({ id: $.props.id, text: $.props.text })),
    Copied: ($) => $.evolve({ state: "copied" }).run(Rest.make({})),
    Refused: ($) => $.evolve({ state: "refused" }),
    Rested: ($) => $.evolve({ state: "idle" }),
  },
  view: (h, { state }) => {
    const { id, label, text, hint, inline = false } = h.props;
    const copied = state === "copied";
    const copy = Button(h, { variant: "ghost", size: inline ? "icon-xs" : "xs", class: "text-muted-foreground" })
      .attr("aria-label", `${copied ? "Copied" : "Copy"} ${label.charAt(0).toLowerCase()}${label.slice(1)}`)
      .on("click", () => Message.Pressed())
      .children(Icon(h, copied ? CheckIcon : CopyIcon, copied ? { class: "text-emerald-400" } : {}), inline ? null : copied ? "Copied" : "Copy");
    const below = [
      state === "refused" ? h.p.class("text-xs leading-relaxed text-amber-300").children("This browser did not let Factorify copy it. It is selected now, so you can copy it yourself.") : null,
      h.span.class("sr-only").attr("role", "status").children(copied ? "Copied" : ""),
    ];
    return inline
      ? h.div.class("min-w-0").children(
          h.div.class("flex min-w-0 items-start gap-1").children(h.code.attr("id", id).class("min-w-0 py-0.5 font-mono text-xs leading-relaxed break-all text-muted-foreground select-all").children(text), copy),
          ...below,
        )
      : h.div.class("min-w-0 space-y-1.5").children(
          h.div.class("flex items-center justify-between gap-2").children(h.span.class(fieldLabelClass).children(label), copy),
          h.pre
            .attr("id", id)
            .class("rounded-lg border border-input bg-input/30 px-2.5 py-2 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap text-foreground select-all")
            .children(text),
          hint === undefined ? null : h.p.class(cn(fieldHintClass)).children(hint),
          ...below,
        );
  },
});
