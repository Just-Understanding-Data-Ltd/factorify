/** A signing secret while it is still known: shown this once, to copy, and gone for good when somebody says they are done. */
import { SIGNATURE_HEADER } from "@factorify/application/control-plane/schemas";
import { Effect, Redacted, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { Dialog } from "@wb/components/ui/dialog";
import { fieldHintClass, fieldLabelClass } from "@wb/components/ui/labelled-field";
import { copies } from "@wb/lib/clipboard";
import { Icon } from "@wb/lib/icon";
import { CheckIcon, CopyIcon, TriangleAlertIcon } from "@wb/lib/icons";

/**
 * The secret stays redacted wherever it is kept or passed on, so that no log and no history of the browser writes it
 * down. It is unwrapped in two places only: to show it, and to copy it.
 */
const Secret = Schema.Redacted(Schema.String);

const Message = UiSchema.TaggedEnum({ Pressed: {}, Copied: {}, Refused: {}, Rested: {}, Closed: {} });

export const SecretOnceEvents = UiSchema.TaggedEnum({ Closed: {} });

/** The id of the element that shows it, which is selected when the browser lets nothing be copied for it. */
const SHOWN_IN = "signing-secret";

const CopySecret = Command.make("CopySecret", { args: { secret: Secret } }, ({ secret }) =>
  copies(Redacted.value(secret), SHOWN_IN).pipe(Effect.map((copied) => (copied ? Message.Copied() : Message.Refused()))),
);

const RestSecret = Command.make("RestSecret", { mode: "switch" }, () => Effect.sleep("2 seconds").pipe(Effect.as(Message.Rested())));

export const SecretOnce = Html.component({
  name: "SecretOnce",
  props: Schema.Struct({
    secret: Secret,
    /** The name of the webhook that signs with it. */
    name: Schema.String,
    /** It replaces one that the receiver has. */
    rotated: Schema.Boolean,
    /** The id of what gets the focus when it is closed. */
    returnTo: Schema.String,
  }),
  model: Schema.Struct({ state: Schema.Literals(["idle", "copied", "refused"]) }),
  message: Message,
  events: SecretOnceEvents,
  // What it shows is known this once, so nothing of it is brought back.
  restore: false,
}).make({
  init: () => ({ state: "idle" }),
  update: {
    Pressed: ($) => $.run(CopySecret.make({ secret: $.props.secret })),
    Copied: ($) => $.evolve({ state: "copied" }).run(RestSecret.make({})),
    Refused: ($) => $.evolve({ state: "refused" }),
    Rested: ($) => $.evolve({ state: "idle" }),
    Closed: ($) => $.emit(SecretOnceEvents.Closed()),
  },
  view: (h, { state }) => {
    const { secret, name, rotated, returnTo } = h.props;
    const copied = state === "copied";
    return h.div.class("contents").children(
      Dialog(
        h,
        {
          title: rotated ? `The new secret of "${name}"` : `"${name}" is told from now on`,
          text: rotated
            ? "Every delivery is signed with this one from now on. Give it to the receiver, which refuses them until it has it."
            : "Every delivery is signed with this secret. Give it to the receiver, so that it can tell that a delivery is from here.",
          onClose: Message.Closed(),
          returnTo,
          // Only the button below closes it: a stray Escape would take away the only showing.
          stays: true,
          footer: [
            h.p.class("mr-auto min-w-0 flex-1 basis-full text-xs leading-relaxed text-muted-foreground sm:basis-52").children("Once this is closed, nobody can read it again."),
            Button(h, { class: "max-sm:h-9" }).on("click", () => Message.Closed()).children("I have kept it"),
          ],
        },
        h.div.class("space-y-5").children(
          h.div.class("min-w-0 space-y-1.5").children(
            h.div.class("flex items-center justify-between gap-2").children(
              h.span.class(fieldLabelClass).children("Signing secret"),
              Button(h, { variant: "ghost", size: "xs", class: "text-muted-foreground" })
                .attr("aria-label", copied ? "Copied the signing secret" : "Copy the signing secret")
                .on("click", () => Message.Pressed())
                .children(Icon(h, copied ? CheckIcon : CopyIcon, copied ? { class: "text-emerald-400" } : {}), copied ? "Copied" : "Copy"),
            ),
            h.pre
              .attr("id", SHOWN_IN)
              .class("rounded-lg border border-input bg-input/30 px-2.5 py-2 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap text-foreground select-all")
              .children(Redacted.value(secret)),
            state === "refused" ? h.p.class("text-xs leading-relaxed text-amber-300").children("This browser did not let Factorify copy it. It is selected now, so you can copy it yourself.") : null,
            h.span.class("sr-only").attr("role", "status").children(copied ? "Copied" : ""),
          ),
          h.div.attr("role", "note").class("flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs leading-relaxed text-amber-200").children(
            Icon(h, TriangleAlertIcon, { class: "mt-0.5 size-3.5 shrink-0" }),
            h.p.class("min-w-0").children(
              "This is the only time that it is shown. Keep it where the receiver keeps its secrets, not in a chat or a ticket. ",
              rotated ? "If it gets lost, rotate the secret again." : "If it gets lost, rotate the secret: that makes a new one.",
            ),
          ),
          h.div.class("space-y-1.5").children(
            h.p.class(fieldLabelClass).children("How a delivery is signed"),
            h.p.class(fieldHintClass).children(
              "Its ",
              h.code.class("font-mono text-foreground/90").children(SIGNATURE_HEADER),
              " header is ",
              h.code.class("font-mono wrap-anywhere text-foreground/90").children("t=<seconds since 1970>,v1=<signature>"),
              ". The signature is the HMAC-SHA256 of the time, a dot and the exact bytes of the body, with this secret, in hex. Refuse one whose time is more than five minutes old.",
            ),
          ),
        ),
      ),
    );
  },
});
