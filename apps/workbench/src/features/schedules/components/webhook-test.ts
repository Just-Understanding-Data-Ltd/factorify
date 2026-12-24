/** Sending a webhook a call of one's own, to see what comes of it. */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { FactoryInputFieldSchema } from "@factorify/application/control-plane/schemas";
import { Button } from "@wb/components/ui/button";
import { Dialog } from "@wb/components/ui/dialog";
import { LabelledField } from "@wb/components/ui/labelled-field";
import { Textarea } from "@wb/components/ui/textarea";
import { actionsId } from "@wb/features/schedules/components/list-row";
import { RunLink } from "@wb/features/schedules/components/run-link";
import { TestWebhookCommand } from "@wb/features/schedules/queries";
import { exampleBody, obstacleInWords, verdictOn } from "@wb/features/schedules/webhook-words";
import { Busy } from "@wb/lib/field-schemas";
import { prettyJson } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { SendIcon } from "@wb/lib/icons";
import { answeredBy } from "@wb/lib/results";
import type { StartField } from "@wb/lib/start-values";
import type { WebhookTriggerView } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const OutcomeSchema = Schema.Struct({ text: Schema.String, runId: Schema.NullOr(Schema.String) });
type Outcome = typeof OutcomeSchema.Type;

const Message = UiSchema.TaggedEnum({
  Typed: { body: Schema.String },
  Sent: {},
  Heard: { outcome: OutcomeSchema },
  Closed: {},
});
// A call that does not fit is answered so as well, and that one was sent.
const ends = answeredBy((why) => Message.Heard({ outcome: { text: `That did not work. ${why}`, runId: null } }));

export const WebhookTestEvents = UiSchema.TaggedEnum({ Closed: {} });

const outcomeOf = ({ status, detail, runId }: (typeof cp.webhooks.testWebhook.output)["Type"]): Outcome => {
  if (status === "enqueued") return { text: "It started a run.", runId: runId ?? null };
  return { text: `It started nothing. ${status === "disabled" ? "The webhook is off" : detail}.`, runId: null };
};

/** Why no test can be sent now, or undefined. */
const whyNot = (webhook: WebhookTriggerView, fields: ReadonlyArray<StartField>): string | undefined => {
  if (!webhook.enabled) return "This webhook is off, so a test is refused as every call is. Turn it on first.";
  const obstacle = obstacleInWords(webhook, fields);
  return obstacle && `A test is refused, as every call is. ${obstacle.text}.`;
};

const TONES = { good: "text-emerald-300", waits: "text-amber-300", bad: "text-red-300" } as const;

export const WebhookTest = Html.component({
  name: "WebhookTest",
  props: Schema.Struct({
    webhook: cp.webhooks.listWebhooks.output.fields.triggers.value,
    /** What the workflow of its factory reads, as far as it says. */
    fields: Schema.Array(FactoryInputFieldSchema),
  }),
  model: Schema.Struct({ body: Schema.String, busy: Busy, outcome: Schema.NullOr(OutcomeSchema) }),
  message: Message,
  events: WebhookTestEvents,
}).make({
  init: ({ props: { webhook, fields } }) => ({ body: prettyJson(exampleBody(webhook, fields)), busy: false, outcome: null }),
  update: {
    Typed: ($, { body }) => $.evolve({ body, outcome: null }),
    Sent: ($) => {
      const { webhook, fields } = $.props;
      const { body, busy } = $.model;
      if (busy || whyNot(webhook, fields) !== undefined || verdictOn(body, webhook, fields).tone === "bad") return $;
      return $.evolve({ busy: true, outcome: null }).run(TestWebhookCommand.make({ triggerId: webhook.id, rawBody: body }).pipe(ends((answer) => Message.Heard({ outcome: outcomeOf(answer) }))));
    },
    Heard: ($, { outcome }) => $.evolve({ busy: false, outcome }),
    Closed: ($) => $.emit(WebhookTestEvents.Closed()),
  },
  view: (h, { body, busy, outcome }) => {
    const { webhook, fields } = h.props;
    const refused = whyNot(webhook, fields);
    const verdict = verdictOn(body, webhook, fields);
    return h.div.class("contents").children(
      Dialog(
        h,
        {
          title: `Send a test to "${webhook.name}"`,
          text: "It counts as a real call: when it gets through, a real run starts.",
          onClose: Message.Closed(),
          returnTo: actionsId(webhook.id),
          onSubmit: Message.Sent(),
          footer: [
            Button(h, { variant: "outline", class: "max-sm:h-9" }).on("click", () => Message.Closed()).children(outcome === null ? "Cancel" : "Done"),
            Button(h, { class: "max-sm:h-9", props: { disabled: busy || refused !== undefined || verdict.tone === "bad", focusableWhenDisabled: busy, type: "submit" } }).children(Icon(h, SendIcon, { class: "size-3.5" }), "Send"),
          ],
        },
        h.div.class("space-y-4").children(
          refused === undefined ? null : h.p.class("rounded-lg bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-200").children(refused),
          LabelledField(
            h,
            { label: "What to send", hint: h.span.class(TONES[verdict.tone]).children(verdict.text) },
            Textarea(h, { class: "min-h-28 font-mono text-base md:text-xs", props: { value: body }, onUpdate: ({ value }) => Message.Typed({ body: value }) }).attrs({ spellcheck: "false", autocapitalize: "off" }),
          ),
          h.div.attr("role", "status").children(
            outcome === null
              ? null
              : h.p.class(cn("text-sm", outcome.runId === null ? "text-amber-200" : "text-foreground")).children(
                  outcome.text,
                  outcome.runId === null ? null : [" ", RunLink(h, { class: "font-medium underline", runId: outcome.runId }).children("Open the run")],
                ),
          ),
        ),
      ),
    );
  },
});
