/** All that another app needs to call a webhook: its address, how a call is signed, and the secret while it is still known. */
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { CopyField } from "@wb/components/ui/copy-field";
import { Dialog } from "@wb/components/ui/dialog";
import { fieldHintClass, fieldLabelClass } from "@wb/components/ui/labelled-field";
import { Sentence } from "@wb/features/schedules/components/sentence";
import { addressAt, exampleRequest, isOnlyHere, whatToSend } from "@wb/features/schedules/webhook-words";
import type { StartField } from "@wb/lib/start-values";
import type { WebhookTriggerView } from "@wb/lib/types";

const ONLY_HERE = "This address only works on this computer. For calls from another one, open Factorify by the address that it has there, and copy this again.";
const REACHED = "The other app has to be able to reach it. One on the internet cannot, while Factorify is on a private network.";

export const WebhookAccess = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly webhook: WebhookTriggerView;
    /** What the workflow of its factory reads, as far as it says. */
    readonly fields: ReadonlyArray<StartField>;
    readonly origin: string;
    /** Only known right after the webhook was made. */
    readonly secret: string | null;
    /** The id of what gets the focus when it is closed. */
    readonly returnTo: string;
    readonly onClose: Msg;
  },
) => {
  const { webhook, fields, origin, secret, returnTo, onClose } = opts;
  const address = addressAt(origin, webhook);
  const told = (label: string, ...text: ReadonlyArray<View.Input<Msg>>) => h.div.class("space-y-1.5").children(h.p.class(fieldLabelClass).children(label), h.p.class(fieldHintClass).children(...text));
  return Dialog(
    h,
    {
      title: secret === null ? `How to call "${webhook.name}"` : `"${webhook.name}" can be called now`,
      text: secret === null ? "The other app calls this address, and signs each call with the secret of the webhook." : "Give the other app this address and this secret. It signs each call with the secret, so that nobody else can start runs.",
      onClose,
      returnTo,
      footer: Button(h, { class: "max-sm:h-9" }).on("click", () => onClose).children("Done"),
    },
    h.div.class("space-y-5").children(
      CopyField(h, { key: "address", props: { id: "webhook-address", label: "Address", text: address, hint: isOnlyHere(origin) ? ONLY_HERE : REACHED } }),
      secret === null
        ? told("Secret", `It was shown when the webhook was made, and looks like ${webhook.secretHint}. If nobody has it any more, make a new webhook.`)
        : CopyField(h, { key: "secret", props: { id: "webhook-secret", label: "Secret", text: secret, hint: "This is the only time that it is shown. Keep it where the other app keeps its secrets." } }),
      told("What to send", ...Sentence(h, whatToSend(webhook, fields))),
      CopyField(h, {
        key: "example",
        props: {
          id: "webhook-example",
          label: "Example request",
          text: exampleRequest(address, webhook, fields),
          hint: "To try it, paste it into a terminal with the secret in its first line. When it gets through, a real run starts.",
        },
      }),
    ),
  );
};
