/** Making an outbound webhook and changing one: where it is sent, what it is told of, and of whose runs. A new one ends in its secret, shown once. */
import { OUTBOUND_WEBHOOK_EVENTS } from "@factorify/application/control-plane/schemas";
import { Schema, Struct } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { FormDialog } from "@wb/components/ui/dialog";
import { Fold } from "@wb/components/ui/fold";
import { Input } from "@wb/components/ui/input";
import { CheckField, controlClass, fieldHintClass, fieldLabelClass, LabelledField } from "@wb/components/ui/labelled-field";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { SecretOnce } from "@wb/features/outbound-webhooks/components/secret-once";
import { isSentInTheClear, newOutboundDraft, type OutboundDraft, OutboundDraftSchema, outboundDraftOf, readOutboundDraft } from "@wb/features/outbound-webhooks/outbound-draft";
import { eventInWords } from "@wb/features/outbound-webhooks/outbound-words";
import { CreateOutboundWebhookCommand, OutboundWebhookSchema, UpdateOutboundWebhookCommand, WithSecretSchema } from "@wb/features/outbound-webhooks/queries";
import { Busy } from "@wb/lib/field-schemas";
import { WorkspacesQuery } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import { cn, sentence, toggled } from "@wb/lib/utils";

const Message = UiSchema.TaggedEnum({
  Changed: { change: Schema.Struct(Struct.map(OutboundDraftSchema.fields, Schema.optionalKey)) },
  ToggledRest: { open: Schema.Boolean },
  Submitted: {},
  /** A new one is there, with the secret that only this answer tells. */
  Created: { made: WithSecretSchema },
  Saved: { name: Schema.String },
  NotSaved: { why: Schema.String },
  Closed: {},
});
const change = (changed: Partial<OutboundDraft>) => Message.Changed({ change: changed });
const ends = answeredBy((why) => Message.NotSaved({ why }));

export const OutboundFormEvents = UiSchema.TaggedEnum({ Closed: {} });

/** The list of the workspaces that there are, which the field for one offers. */
const WORKSPACES = "outbound-workspaces";

/** For what is typed as a program has it: no keyboard is to begin it with a capital or to put it right. */
const Exact = <Msg>(h: Html.H<Msg>, value: string, example: string, onType: (value: string) => Msg) =>
  Input(h, { class: cn(controlClass, "font-mono"), props: { value }, onUpdate: (typed) => onType(typed.value) }).attrs({ placeholder: example, autocapitalize: "off", autocomplete: "off", spellcheck: "false" });

export const OutboundForm = Html.component({
  name: "OutboundForm",
  props: Schema.Struct({
    /** The webhook to change, as it was when the form was opened. Null for a new one. */
    saved: Schema.NullOr(OutboundWebhookSchema),
    /** The workspace that a new one is for, unless the form says another. */
    workspace: Schema.NullOr(Schema.String),
    /** The id of what gets the focus when it is closed. */
    returnTo: Schema.String,
  }),
  model: Schema.Struct({
    draft: OutboundDraftSchema,
    restOpen: Schema.Boolean,
    busy: Busy,
    /** Why it was not saved, until something is changed. */
    refusal: Schema.NullOr(Schema.String),
    /**
     * The one that was just made, while its secret is shown. It is redacted, and so nothing of this form is written
     * to the history of the browser: whoever comes back to the page does not find the secret there.
     */
    made: Schema.NullOr(WithSecretSchema),
  }),
  message: Message,
  events: OutboundFormEvents,
  queries: { workspaces: { query: WorkspacesQuery, args: () => ({}) } },
}).make({
  init: ({ props: { saved, workspace } }) => ({ draft: saved === null ? newOutboundDraft(workspace ?? "") : outboundDraftOf(saved), restOpen: false, busy: false, refusal: null, made: null }),
  update: {
    Changed: ($, { change: changed }) => $.evolve({ draft: { ...$.model.draft, ...changed }, refusal: null }),
    ToggledRest: ($, { open }) => $.evolve({ restOpen: open }),
    Submitted: ($) => {
      const { saved } = $.props;
      const { create, changes } = readOutboundDraft($.model.draft, saved);
      // A second press while the first is on its way would make two.
      if ($.model.busy || $.model.made !== null) return $;
      if (saved === null) {
        return create === undefined ? $ : $.evolve({ busy: true, refusal: null }).run(CreateOutboundWebhookCommand.make(create).pipe(ends((made) => Message.Created({ made }))));
      }
      if (changes === undefined) return $;
      if (Object.keys(changes).length === 0) return $.emit(OutboundFormEvents.Closed());
      return $.evolve({ busy: true, refusal: null }).run(
        UpdateOutboundWebhookCommand.make({ webhookId: saved.id, ...changes }).pipe(ends(({ webhook }) => Message.Saved({ name: webhook.name }))),
      );
    },
    Created: ($, { made }) => $.evolve({ busy: false, made }),
    Saved: ($, { name }) => $.send(ToastProvider, toast.success({ id: "outbound-saved", title: `Saved "${name}"` })).emit(OutboundFormEvents.Closed()),
    NotSaved: ($, { why }) => $.evolve({ busy: false, refusal: why }),
    // It stays until there is an answer: nobody would hear that it was not saved.
    Closed: ($) => $.emit(OutboundFormEvents.Closed()),
  },
  view: (h, { draft, restOpen, busy, refusal, made }) => {
    const { saved, returnTo } = h.props;
    if (made !== null) {
      return h.div.class("contents").children(
        SecretOnce(h, { key: "secret", props: { secret: made.secret, name: made.webhook.name, rotated: false, returnTo }, onEmit: () => Message.Closed() }),
      );
    }
    const { wrong, lacks, create, changes } = readOutboundDraft(draft, saved);
    const workspaces = lastLoaded(h.queries.workspaces) ?? [];
    const wide = draft.workspaceId.trim() === "";
    return h.div.class("contents").children(
      FormDialog(
        h,
        {
          title: saved === null ? "New outbound webhook" : `Edit "${saved.name}"`,
          text:
            saved === null
              ? "An address of yours that is told what runs did, each time with a signed POST of JSON. Its signing secret is shown once, when it is made."
              : "What you change holds for what is sent from now on, also for what waits. Its signing secret stays.",
          onClose: Message.Closed(),
          returnTo,
          onSubmit: Message.Submitted(),
          lacks: lacks ?? (Object.keys(wrong).length > 0 ? "Put right what is marked above" : undefined),
          refusal: refusal && `It was not saved. ${refusal}`,
          send: busy ? "Saving..." : saved === null ? "Make webhook" : "Save",
          canSend: (create ?? changes) !== undefined,
          busy,
        },
        h.div.class("space-y-5").children(
          LabelledField(
            h,
            { label: "Name", hint: "What it is for, such as the system that it tells.", wrong: wrong.name },
            Input(h, { class: controlClass, props: { value: draft.name }, onUpdate: ({ value }) => change({ name: value }) }).attrs({ placeholder: "Billing", autocomplete: "off" }),
          ),
          LabelledField(
            h,
            {
              label: "Address",
              hint: [
                h.span.class("block").children("Where each delivery is sent. The control plane has to reach it, and one on this machine or a private network is refused."),
                isSentInTheClear(draft.url)
                  ? h.span.class("mt-1 block text-amber-300").children("This address is not https: whoever is on the way can read what is sent to it.")
                  : null,
              ],
              wrong: wrong.url,
            },
            Exact(h, draft.url, "https://example.com/hooks/factorify", (url) => change({ url })).attrs({ inputmode: "url", type: "url" }),
          ),
          h.fieldset.class("min-w-0 space-y-2").children(
            h.legend.class(cn(fieldLabelClass, "mb-1.5")).children("Told when a run"),
            OUTBOUND_WEBHOOK_EVENTS.map((event) =>
              h.div.key(event).class("flex flex-wrap items-center gap-x-2.5 gap-y-0.5").children(
                CheckField(h, { label: sentence(eventInWords(event)), checked: draft.events.includes(event), onToggle: change({ events: toggled(draft.events, event) }) }),
                h.code.class("font-mono text-[11px] text-muted-foreground").children(event),
              ),
            ),
            wrong.events === undefined
              ? h.p.class(fieldHintClass).children("Every end but passing counts as ending without passing, and the delivery says which it was.")
              : h.p.attr("role", "alert").class("text-xs leading-relaxed text-red-300").children(wrong.events),
          ),
          LabelledField(
            h,
            {
              label: "Workspace",
              hint: wide ? "Empty: it is told of every run, of any workspace or of none." : `Only the runs of "${draft.workspaceId.trim()}". Empty it for every run.`,
              wrong: wrong.workspaceId,
            },
            Exact(h, draft.workspaceId, "Every run", (workspaceId) => change({ workspaceId })).attr("list", WORKSPACES),
          ),
          h.datalist.attr("id", WORKSPACES).children(workspaces.map(({ workspaceId }) => h.option.key(workspaceId).attr("value", workspaceId))),
          Fold(
            h,
            {
              label: "More options",
              summary: `${draft.enabled ? "Turned on" : "Turned off"}, ${draft.workbenchUrl.trim() === "" ? "reviews are named by their path" : "reviews are named by their address"}`,
              open: restOpen,
              onToggle: ({ open }) => Message.ToggledRest({ open }),
            },
            LabelledField(
              h,
              {
                label: "Address of the workbench",
                hint: "What the link to a review begins with, in a delivery that says a run waits for one. Without it the link is a path.",
                wrong: wrong.workbenchUrl,
              },
              Exact(h, draft.workbenchUrl, "https://factorify.example.com", (workbenchUrl) => change({ workbenchUrl })).attrs({ inputmode: "url" }),
            ),
            h.div.class("space-y-1.5").children(
              CheckField(h, { label: "Turned on", checked: draft.enabled, onToggle: change({ enabled: !draft.enabled }) }),
              h.p.class(fieldHintClass).children(
                saved !== null && !saved.enabled
                  ? "Turning it on sends what waited, in order. What happened while it was off is not sent."
                  : "While it is off nothing is sent, and what happens meanwhile is not sent later.",
              ),
            ),
          ),
        ),
      ),
    );
  },
});
