/** Making a webhook and changing one: what runs, which calls start it, and the rest folded away. */
import { Schema, Struct } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Button } from "@wb/components/ui/button";
import { Dialog } from "@wb/components/ui/dialog";
import { Fold } from "@wb/components/ui/fold";
import { Input } from "@wb/components/ui/input";
import { controlClass, fieldHintClass, fieldLabelClass, LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { BanditsQuery } from "@wb/features/bandits/queries";
import { actionsId } from "@wb/features/schedules/components/list-row";
import { armName, FactoryField, QueueField, VariantField } from "@wb/features/schedules/components/run-fields";
import { CreateWebhookCommand, IntakeQueuesQuery, UpdateWebhookCommand, WebhooksListQuery } from "@wb/features/schedules/queries";
import { changesIn, freeName, isTaken, withFactory } from "@wb/features/schedules/run-target";
import {
  type Condition,
  HEADERS,
  newCondition,
  newWebhookDraft,
  readWebhookDraft,
  TESTS,
  type WebhookDraft,
  WebhookDraftSchema,
  webhookDraftOf,
  webhookFieldsIn,
  webhookRestInWords,
  whatConditionLacks,
} from "@wb/features/schedules/webhook-draft";
import { chosenFactory } from "@wb/lib/factory-choice";
import { Icon } from "@wb/lib/icon";
import { PlusIcon, XIcon } from "@wb/lib/icons";
import { FactoriesQuery } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import type { FactoryRow, WebhookTriggerView } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const WebhookSchema = cp.webhooks.listWebhooks.output.fields.triggers.value;

const Message = UiSchema.TaggedEnum({
  Changed: { change: Schema.Struct(Struct.map(WebhookDraftSchema.fields, Schema.optionalKey)) },
  AddedCondition: {},
  RemovedCondition: { index: Schema.Number },
  PickedFactory: { factoryId: Schema.String },
  ToggledRest: { open: Schema.Boolean },
  Submitted: {},
  Created: { webhook: WebhookSchema, secret: Schema.String },
  Saved: { name: Schema.String },
  NotSaved: { why: Schema.String },
  Closed: {},
});
const change = (changed: Partial<WebhookDraft>) => Message.Changed({ change: changed });
const ends = answeredBy((why) => Message.NotSaved({ why }));

export const WebhookFormEvents = UiSchema.TaggedEnum({
  Closed: {},
  /** A new one is there. Its secret is known only now. */
  Created: { webhook: WebhookSchema, secret: Schema.String },
});

/** What the form is about, from what it was given, what is filled in and what is loaded. */
const subject = (
  { saved, draft }: { readonly saved: WebhookTriggerView | null; readonly draft: WebhookDraft },
  loaded: { readonly factories: ReadonlyArray<FactoryRow>; readonly webhooks: ReadonlyArray<WebhookTriggerView> | null },
) => {
  const { factories, webhooks } = loaded;
  const factory = draft.factoryId === "" ? chosenFactory(undefined, factories) : factories.find(({ id }) => id === draft.factoryId);
  const names = (webhooks ?? []).filter(({ id }) => id !== saved?.id).map(({ name }) => name);
  const suggestedName = saved?.name ?? freeName(factory?.name ?? "", names);
  const now = webhooks?.find(({ id }) => id === saved?.id);
  return {
    factory,
    names,
    suggestedName,
    answer: readWebhookDraft(draft, { factory, suggestedName }),
    deleted: saved !== null && webhooks !== null && now === undefined,
    changedSince: saved !== null && now !== undefined && Object.keys(changesIn(webhookFieldsIn(saved), webhookFieldsIn(now))).length > 0,
  };
};

/** The first field of a condition, by its place. */
const ConditionPart = Html.ref("ConditionPart", "input");
const AddCondition = Html.ref("AddCondition", "button");

/** One thing that a call has to say. */
const ConditionFields = <Msg>(h: Html.H<Msg>, opts: { readonly condition: Condition; readonly index: number; readonly onChange: (condition: Condition) => Msg; readonly onRemove: Msg }) => {
  const { condition, index, onChange } = opts;
  const lacks = whatConditionLacks(condition);
  const typed = (value: string, label: string, example: string, onUpdate: (event: { readonly value: string }) => Msg) =>
    Input(h, { class: cn(controlClass, "font-mono"), props: { value }, onUpdate }).attrs({ "aria-label": label, placeholder: example, autocapitalize: "off", autocomplete: "off", spellcheck: "false" });
  return h.div.class("space-y-1.5").children(
    h.div.class("grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_8rem_minmax(0,1fr)_auto]").children(
      h.div.class("max-sm:col-span-2").children(typed(condition.path, "Part of the call", "event", ({ value }) => onChange({ ...condition, path: value })).ref(ConditionPart.at(index))),
      h.div.class("max-sm:row-start-2").children(
        NativeSelect(h, {
          class: `w-full ${controlClass}`,
          value: condition.op,
          onChange: ({ value }) => onChange({ ...condition, op: TESTS.find((test) => test.value === value)?.value ?? "eq" }),
        })
          .attr("aria-label", "Has to")
          .children(nativeSelectOptions(h, TESTS)),
      ),
      h.div.class("max-sm:col-span-2 max-sm:col-start-2 max-sm:row-start-2").children(
        condition.op === "exists" ? null : typed(condition.value, "Value", condition.op === "in" ? "one, another" : "post.published", ({ value }) => onChange({ ...condition, value })),
      ),
      Button(h, { variant: "ghost", size: "icon-sm", class: "text-muted-foreground max-sm:col-start-3 max-sm:row-start-1" })
        .attr("aria-label", "Remove the condition")
        .on("click", () => opts.onRemove)
        .children(Icon(h, XIcon)),
    ),
    lacks === undefined ? null : h.p.class(fieldHintClass).children(lacks),
  );
};

/** Which calls start a run: every one, or those for which all of the conditions hold. */
const Conditions = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly conditions: ReadonlyArray<Condition>; readonly onChange: (conditions: ReadonlyArray<Condition>) => Msg; readonly onAdd: Msg; readonly onRemove: (index: number) => Msg },
) => {
  const { conditions, onChange } = opts;
  const none = conditions.length === 0;
  return h.fieldset.class("min-w-0 space-y-2").children(
    h.legend.class(cn(fieldLabelClass, "mb-1.5")).children("Which calls start a run"),
    h.p.class(fieldHintClass).children(
      none
        ? "Every call starts a run. With a condition only some do, such as those whose event is post.published."
        : "Only those for which this holds. Name a part of the call as its JSON does, with a dot for one inside another: data.title.",
    ),
    conditions.map((condition, index) =>
      h.div.key(String(index)).children(
        ConditionFields(h, {
          condition,
          index,
          onChange: (changed) => onChange(conditions.map((other, at) => (at === index ? changed : other))),
          onRemove: opts.onRemove(index),
        }),
      ),
    ),
    Button(h, { variant: "outline", size: "sm" })
      .ref(AddCondition)
      .on("click", () => opts.onAdd)
      .children(Icon(h, PlusIcon), none ? "Add a condition" : "Add another condition"),
  );
};

export const WebhookForm = Html.component({
  name: "WebhookForm",
  props: Schema.Struct({
    /** The webhook to change, as it was when the form was opened. Null for a new one. */
    saved: Schema.NullOr(WebhookSchema),
  }),
  model: Schema.Struct({ draft: WebhookDraftSchema, restOpen: Schema.Boolean, busy: Schema.Boolean }),
  message: Message,
  events: WebhookFormEvents,
  queries: {
    webhooks: { query: WebhooksListQuery, args: () => ({}) },
    factories: { query: FactoriesQuery, args: () => ({}) },
    bandits: { query: BanditsQuery, args: () => ({}) },
    queues: { query: IntakeQueuesQuery, args: () => ({}) },
  },
}).make({
  init: ({ props: { saved } }) => ({ draft: saved === null ? newWebhookDraft : webhookDraftOf(saved), restOpen: false, busy: false }),
  update: {
    Changed: ($, { change: changed }) => $.evolve({ draft: { ...$.model.draft, ...changed } }),
    AddedCondition: ($) => {
      const { conditions } = $.model.draft;
      return $.evolve({ draft: { ...$.model.draft, conditions: [...conditions, newCondition] } }).run(HtmlCommand.focus(ConditionPart.at(conditions.length), () => Component.noop));
    },
    RemovedCondition: ($, { index }) =>
      $.evolve({ draft: { ...$.model.draft, conditions: $.model.draft.conditions.filter((_, at) => at !== index) } }).run(HtmlCommand.focus(AddCondition, () => Component.noop)),
    PickedFactory: ($, { factoryId }) => $.evolve({ draft: withFactory($.model.draft, factoryId, $.props.saved) }),
    ToggledRest: ($, { open }) => $.evolve({ restOpen: open }),
    Submitted: ($) => {
      const { saved } = $.props;
      const { answer, deleted } = subject({ saved, draft: $.model.draft }, { factories: lastLoaded($.queries.factories) ?? [], webhooks: lastLoaded($.queries.webhooks) });
      if (!answer.ok || $.model.busy) return $;
      if (saved === null || deleted) {
        return $.evolve({ busy: true }).run(
          CreateWebhookCommand.make({ ...answer.fields, ...answer.headers }).pipe(ends(({ trigger, signingSecretOnce }) => Message.Created({ webhook: trigger, secret: signingSecretOnce }))),
        );
      }
      const changes = changesIn(webhookFieldsIn(saved), answer.fields);
      if (Object.keys(changes).length === 0) return $.emit(WebhookFormEvents.Closed());
      return $.evolve({ busy: true }).run(UpdateWebhookCommand.make({ triggerId: saved.id, ...changes }).pipe(ends(({ trigger }) => Message.Saved({ name: trigger.name }))));
    },
    Created: ($, created) => $.emit(WebhookFormEvents.Created(created)),
    Saved: ($, { name }) => $.send(ToastProvider, toast.success({ id: "webhook-saved", title: `Saved "${name}"` })).emit(WebhookFormEvents.Closed()),
    NotSaved: ($, { why }) => $.send(ToastProvider, toast.error({ id: "webhook-error", title: "The webhook was not saved", description: why })).evolve({ busy: false }),
    Closed: ($) => $.emit(WebhookFormEvents.Closed()),
  },
  view: (h, { draft, restOpen, busy }) => {
    const { saved } = h.props;
    const factories = lastLoaded(h.queries.factories);
    const { factory, names, suggestedName, answer, deleted, changedSince } = subject({ saved, draft }, { factories: factories ?? [], webhooks: lastLoaded(h.queries.webhooks) });
    const factoryId = draft.factoryId || (factory?.id ?? "");
    const name = draft.name ?? suggestedName;
    const arms = lastLoaded(h.queries.bandits)?.arms ?? [];
    const isNew = saved === null || deleted;
    const notice = deleted
      ? "This webhook was deleted while the form was open. You can create it again from what is here, with a new address and secret."
      : changedSince
        ? "This webhook was changed while the form was open. What you leave alone here stays as it is there."
        : undefined;
    // What is wrong with a condition is said at it.
    const lacks = factories === null ? "The factories are still loading" : answer.ok || answer.about === "conditions" ? undefined : answer.message;

    return h.div.class("contents").children(
      Dialog(
        h,
        {
          title: saved === null ? "New webhook" : "Edit webhook",
          text: saved === null ? "It gives another app an address to call, and starts a run when that is called. What the app sends becomes the start values of the run." : "Its address and its secret stay as they are.",
          onClose: Message.Closed(),
          returnTo: saved === null ? undefined : actionsId(saved.id),
          onSubmit: Message.Submitted(),
          footer: [
            lacks === undefined ? null : h.p.class("mr-auto min-w-0 flex-1 basis-52 text-xs text-muted-foreground").children(lacks),
            Button(h, { variant: "outline", class: "max-sm:h-9" }).on("click", () => Message.Closed()).children("Cancel"),
            Button(h, { class: "max-sm:h-9", props: { disabled: busy || factories === null || !answer.ok, type: "submit" } }).children(deleted ? "Create it again" : isNew ? "Create webhook" : "Save"),
          ],
        },
        h.div.class("space-y-5").children(
          notice === undefined ? null : h.p.class("rounded-lg bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-200").children(notice),
          h.div.class("grid gap-4 sm:grid-cols-2").children(
            FactoryField(h, { factories, factoryId, onPick: (picked) => Message.PickedFactory({ factoryId: picked }) }),
            LabelledField(
              h,
              { label: "Name", hint: isTaken(name, names) ? "Another webhook has this name too" : undefined },
              Input(h, { class: controlClass, props: { value: name }, onUpdate: ({ value }) => change({ name: value }) }),
            ),
          ),
          Conditions(h, {
            conditions: draft.conditions,
            onChange: (conditions) => change({ conditions }),
            onAdd: Message.AddedCondition(),
            onRemove: (index) => Message.RemovedCondition({ index }),
          }),
          Fold(
            h,
            {
              label: "More options",
              summary: webhookRestInWords(draft, { armName: armName(arms, { factoryId, armId: draft.armId }), isNew }),
              open: restOpen,
              onToggle: ({ open }) => Message.ToggledRest({ open }),
            },
            h.div.class("grid gap-4 sm:grid-cols-2").children(
              QueueField(h, { queues: lastLoaded(h.queries.queues), queueId: draft.queueId, onPick: (queueId) => change({ queueId }) }),
              VariantField(h, { arms, factoryId, armId: draft.armId, onPick: (armId) => change({ armId }) }),
              ...(isNew
                ? [
                    LabelledField(
                      h,
                      { label: "Header of the signature", hint: "GitHub sends X-Hub-Signature-256" },
                      Input(h, { class: cn(controlClass, "font-mono"), props: { value: draft.signatureHeader }, onUpdate: ({ value }) => change({ signatureHeader: value }) }).attrs({ placeholder: HEADERS.signatureHeader, spellcheck: "false" }),
                    ),
                    LabelledField(
                      h,
                      { label: "Header of the call's number", hint: "By which a call that comes twice is known. GitHub sends X-GitHub-Delivery" },
                      Input(h, { class: cn(controlClass, "font-mono"), props: { value: draft.idempotencyHeader }, onUpdate: ({ value }) => change({ idempotencyHeader: value }) }).attrs({ placeholder: HEADERS.idempotencyHeader, spellcheck: "false" }),
                    ),
                  ]
                : []),
            ),
          ),
        ),
      ),
    );
  },
});
