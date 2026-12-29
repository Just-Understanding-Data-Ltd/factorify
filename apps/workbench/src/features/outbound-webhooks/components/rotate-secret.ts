/** Giving an outbound webhook a new signing secret: asked first, because the old one stops working at once, and then shown once. */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { AlertDialog } from "@wb/components/ui/dialog";
import { SecretOnce } from "@wb/features/outbound-webhooks/components/secret-once";
import { OutboundWebhookSchema, RotateOutboundSecretCommand, WithSecretSchema } from "@wb/features/outbound-webhooks/queries";
import { Busy } from "@wb/lib/field-schemas";
import { answeredBy } from "@wb/lib/results";

const Message = UiSchema.TaggedEnum({
  Confirmed: {},
  /** It has a new one, which only this answer tells. */
  Rotated: { made: WithSecretSchema },
  Refused: { why: Schema.String },
  Closed: {},
});
const ends = answeredBy((why) => Message.Refused({ why }));

export const RotateSecretEvents = UiSchema.TaggedEnum({ Closed: {} });

export const RotateSecret = Html.component({
  name: "RotateSecret",
  props: Schema.Struct({
    webhook: OutboundWebhookSchema,
    /** The id of what gets the focus when it is closed. */
    returnTo: Schema.String,
  }),
  model: Schema.Struct({
    busy: Busy,
    /** Why it was not done, until somebody tries again. */
    refusal: Schema.NullOr(Schema.String),
    /** The new secret while it is shown. It is redacted, and so nothing of this is written to the history of the browser. */
    made: Schema.NullOr(WithSecretSchema),
  }),
  message: Message,
  events: RotateSecretEvents,
}).make({
  init: () => ({ busy: false, refusal: null, made: null }),
  update: {
    Confirmed: ($) =>
      // A second press while the first is on its way would rotate twice, and the secret shown would not be the one that signs.
      $.model.busy || $.model.made !== null
        ? $
        : $.evolve({ busy: true, refusal: null }).run(RotateOutboundSecretCommand.make({ webhookId: $.props.webhook.id }).pipe(ends((made) => Message.Rotated({ made })))),
    Rotated: ($, { made }) => $.evolve({ busy: false, made }),
    Refused: ($, { why }) => $.evolve({ busy: false, refusal: `It has the secret that it had. ${why}` }),
    // While it is being rotated it stays: the answer is the only thing that ever tells the new secret.
    Closed: ($) => ($.model.busy ? $ : $.emit(RotateSecretEvents.Closed())),
  },
  view: (h, { busy, refusal, made }) => {
    const { webhook, returnTo } = h.props;
    return h.div.class("contents").children(
      made === null
        ? AlertDialog(h, {
            title: `Rotate the secret of "${webhook.name}"?`,
            text: `The secret that it has now (${webhook.secretHint}) stops signing at once, and cannot be had back. Every delivery from then on is signed with a new one, also those that wait, and the receiver refuses them until it has it. The new secret is shown once.`,
            action: busy ? "Rotating..." : "Rotate secret",
            busy,
            refusal,
            returnTo,
            onConfirm: Message.Confirmed(),
            onCancel: Message.Closed(),
          })
        : SecretOnce(h, { key: "secret", props: { secret: made.secret, name: made.webhook.name, rotated: true, returnTo }, onEmit: () => Message.Closed() }),
    );
  },
});
