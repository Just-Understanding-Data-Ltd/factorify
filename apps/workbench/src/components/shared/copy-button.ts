/** A small button that copies a text and says that it did. */
import { Effect, Schema, Stream } from "effect";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Icon } from "@wb/lib/icon";
import { CheckIcon, CopyIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const Message = UiSchema.TaggedEnum({ Clicked: {}, Copied: {}, NotCopied: {}, Settled: {} });

/** The browser lets a page write only while it handles the click, and gives one that was opened over plain http no clipboard at all. */
const CopyText = Command.make("workbench/CopyText", { args: { text: Schema.String } }, ({ text }) =>
  Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(Effect.match({ onSuccess: () => Message.Copied(), onFailure: () => Message.NotCopied() })),
);

const settles = Subscription.make("workbench/CopySettles", Stream.fromEffect(Effect.sleep("2 seconds")).pipe(Stream.map(() => Message.Settled())));

export const CopyButton = Html.component({
  name: "CopyButton",
  props: Schema.Struct({
    text: Schema.String,
    /** What the button is called: "Copy code". */
    label: Schema.String,
    class: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({ outcome: Schema.NullOr(Schema.Literals(["Copied", "Could not copy"])) }),
  message: Message,
}).make({
  init: () => ({ outcome: null }),
  subscriptions: ({ model }) => (model.outcome === null ? [] : [settles]),
  update: {
    Clicked: ($) => $.run(CopyText.make({ text: $.props.text })),
    Copied: ($) => $.evolve({ outcome: "Copied" }),
    NotCopied: ($) => $.evolve({ outcome: "Could not copy" }),
    Settled: ($) => $.evolve({ outcome: null }),
  },
  view: (h, { outcome }) => {
    const label = outcome ?? h.props.label;
    return Button(h, { variant: "ghost", size: "icon-xs", class: cn("text-muted-foreground", h.props.class) })
      .attrs({ "aria-label": label, title: label })
      .on("click", () => Message.Clicked())
      .children(Icon(h, outcome === "Copied" ? CheckIcon : CopyIcon));
  },
});
