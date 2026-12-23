import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { cn } from "@wb/lib/utils";

/** What both forms end in, always in view: what is still missing or why it was not saved, the way out, and the button that sends it. */
export const FormFooter = <Msg>(
  h: Html.H<Msg>,
  opts: {
    /** What has to be put right first. */
    readonly lacks: string | undefined;
    /** Why the control plane did not take it, until something is changed. */
    readonly refusal: string | null;
    readonly onCancel: Msg;
    /** What the button that sends it says. */
    readonly send: string;
    readonly canSend: boolean;
  },
) => {
  const { lacks, refusal, onCancel, send, canSend } = opts;
  // On a phone it is over the buttons, which stay side by side.
  const noteClass = "mr-auto min-w-0 flex-1 basis-full text-xs leading-relaxed wrap-anywhere sm:basis-52";
  return [
    refusal !== null
      ? h.p.attr("role", "alert").class(cn(noteClass, "text-red-300")).children(`It was not saved. ${refusal}`)
      : lacks === undefined
        ? null
        : h.p.class(cn(noteClass, "text-muted-foreground")).children(lacks),
    Button(h, { variant: "outline", class: "max-sm:h-9" }).on("click", () => onCancel).children("Cancel"),
    Button(h, { class: "max-sm:h-9", props: { disabled: !canSend, type: "submit" } }).children(send),
  ];
};
