import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { AlertDialog as AlertDialogPrimitive, Dialog as DialogPrimitive } from "effect/ui/kit";
import { Button } from "@wb/components/ui/button";
import { Icon } from "@wb/lib/icon";
import { XIcon } from "@wb/lib/icons";
import { type ClassOption, cn } from "@wb/lib/utils";

const backdropClass = "fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px]";
/** On a phone it is a sheet at the bottom, as wide as the screen. */
const viewportClass = "fixed inset-0 z-50 grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-10";
const popupClass =
  "relative row-start-2 flex max-h-full min-h-0 w-full min-w-0 flex-col rounded-2xl border border-border bg-popover text-popover-foreground shadow-2xl outline-none max-sm:max-w-none max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0";
const titleClass = "text-lg leading-snug font-semibold wrap-anywhere";
const footerClass = "flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-muted/40 px-5 py-3 sm:rounded-b-2xl sm:px-6";

interface ReturnOption {
  /** The id of what gets the focus when it closes, for a dialog that a menu opened. Else it is what had the focus before. */
  readonly returnTo?: string | undefined;
}

interface DialogOptions<Msg> extends ClassOption, ReturnOption {
  readonly title: string;
  readonly text?: View.Input<Msg>;
  readonly onClose: Msg;
}

/**
 * A window over the page, to do one thing in. Its content scrolls between a title and a footer that stay in view.
 * Escape, the cross and what the footer offers close it. A click beside it does not, so that nothing typed is lost.
 */
export const Dialog = <Msg>(
  h: Html.H<Msg>,
  opts: DialogOptions<Msg> & {
    /** What is filled in here is sent: by the submit button in the footer, or by Enter in a field. */
    readonly onSubmit?: Msg;
    /** Nothing closes it for now. */
    readonly stays?: boolean;
    readonly footer: View.Input<Msg>;
  },
  ...body: ReadonlyArray<View.Input<Msg>>
) =>
  DialogPrimitive(h, {
    props: { open: true, disablePointerDismissal: true, triggerId: opts.returnTo ?? null },
    onEmit: { RequestedClose: () => (opts.stays ? undefined : opts.onClose), RequestedOpen: () => undefined, Settled: () => undefined },
    view: (dialog) => {
      const { onSubmit } = opts;
      const content = [
        h.div.class("shrink-0 space-y-1 px-5 pt-5 pr-12 pb-3 sm:px-6 sm:pt-6 sm:pr-14").children(
          dialog.title(h.h2.class(titleClass)).children(opts.title),
          opts.text ? dialog.description(h.p.class("text-sm text-muted-foreground")).children(opts.text) : null,
        ),
        h.div.class("min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-1 pb-5 sm:px-6").children(...body),
        h.div.class(footerClass).children(opts.footer),
      ];
      const popup = dialog.popup(h.div.class(cn(popupClass, "max-w-xl", opts.class))).children(
        onSubmit === undefined
          ? content
          : h.form.attr("novalidate", "").class("flex min-h-0 flex-1 flex-col").on("submit", () => onSubmit).children(content),
        dialog
          .close(Button(h, { variant: "ghost", size: "icon-sm", class: "absolute top-3 right-3 text-muted-foreground", props: { disabled: opts.stays } }))
          .attr("aria-label", "Close")
          .children(Icon(h, XIcon)),
      );
      return h.div.class("contents").children(
        dialog.portal(h.div)?.children(dialog.backdrop(h.div.class(backdropClass)), dialog.viewport(h.div.class(viewportClass)).children(popup)),
      );
    },
  });

/** What stands beside the buttons at the foot of a dialog. On a phone it is over them, and they stay side by side. */
const noteClass = "mr-auto min-w-0 flex-1 basis-full text-xs leading-relaxed wrap-anywhere sm:basis-52";
const Refusal = <Msg>(h: Html.H<Msg>, why: View.Input<Msg>) => h.p.attr("role", "alert").class(cn(noteClass, "text-red-300")).children(why);

interface FormOptions<Msg> {
  /** What has to be put right first. */
  readonly lacks?: string | undefined;
  /** Why the control plane did not take it, until something is changed. */
  readonly refusal?: View.Input<Msg> | null;
  readonly reset?: { readonly label: string; readonly onReset: Msg };
  /** What the button that sends it says. */
  readonly send: string;
  readonly canSend: boolean;
  /** It is being sent. */
  readonly busy: boolean;
}

/**
 * What a form ends in: why it was not sent or what is still missing, what puts back how it was at first, the way out,
 * and the button that sends it, which keeps the focus meanwhile, for when that fails.
 */
export const FormFooter = <Msg>(h: Html.H<Msg>, opts: FormOptions<Msg> & { readonly onCancel: Msg }) => {
  const { lacks, refusal = null, reset, busy } = opts;
  return [
    refusal !== null
      ? Refusal(h, refusal)
      : lacks === undefined
        ? null
        : h.p.class(cn(noteClass, "text-muted-foreground")).children(lacks),
    reset ? Button(h, { variant: "ghost", class: "mr-auto text-muted-foreground max-sm:h-9" }).on("click", () => reset.onReset).children(reset.label) : null,
    Button(h, { variant: "outline", class: "max-sm:h-9", props: { disabled: busy } }).on("click", () => opts.onCancel).children("Cancel"),
    Button(h, { class: "max-sm:h-9", props: { disabled: busy || !opts.canSend, focusableWhenDisabled: busy, type: "submit" } }).children(opts.send),
  ];
};

/**
 * A dialog with a form in it. While that is being sent it stays, however somebody tries to leave it: what comes of it
 * is said here, and nobody would hear that it was refused.
 */
export const FormDialog = <Msg>(h: Html.H<Msg>, opts: DialogOptions<Msg> & FormOptions<Msg> & { readonly onSubmit: Msg }, ...body: ReadonlyArray<View.Input<Msg>>) =>
  Dialog(h, { ...opts, stays: opts.busy, footer: FormFooter(h, { ...opts, onCancel: opts.onClose }) }, ...body);

/** Asks before something is done that cannot be taken back. The way out has the focus. */
export const AlertDialog = <Msg>(
  h: Html.H<Msg>,
  opts: ReturnOption & {
    readonly title: string;
    readonly text: View.Input<Msg>;
    /** What the button does, such as "Delete". */
    readonly action: string;
    readonly busy: boolean;
    /** Why it was not done, until somebody tries again: where that is said here, the focus stays on the button. */
    readonly refusal?: string | null;
    readonly onConfirm: Msg;
    readonly onCancel: Msg;
  },
) =>
  AlertDialogPrimitive(h, {
    props: { open: true, triggerId: opts.returnTo ?? null },
    onEmit: { RequestedClose: () => opts.onCancel, RequestedOpen: () => undefined, Settled: () => undefined },
    view: (dialog) => {
      const popup = dialog.popup(h.div.class(cn(popupClass, "max-w-md"))).children(
        h.div.class("space-y-2 px-5 py-5 sm:px-6").children(
          dialog.title(h.h2.class(titleClass)).children(opts.title),
          dialog.description(h.p.class("text-sm text-muted-foreground")).children(opts.text),
        ),
        h.div.class(footerClass).children(
          opts.refusal ? Refusal(h, opts.refusal) : null,
          dialog.initialFocus(dialog.close(Button(h, { variant: "outline" }))).children("Cancel"),
          Button(h, { variant: "destructive", props: { disabled: opts.busy, focusableWhenDisabled: opts.refusal !== undefined }, onPress: opts.onConfirm }).children(opts.action),
        ),
      );
      return h.div.class("contents").children(
        dialog.portal(h.div)?.children(dialog.backdrop(h.div.class(backdropClass)), dialog.viewport(h.div.class(viewportClass)).children(popup)),
      );
    },
  });
