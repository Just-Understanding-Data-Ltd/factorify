/** Making a webhook and changing one: what runs, which calls start it, and the rest folded away. */
import { Schema, Struct } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Button } from "@wb/components/ui/button";
import { Dialog, FormFooter } from "@wb/components/ui/dialog";
import { Fold } from "@wb/components/ui/fold";
import { Input } from "@wb/components/ui/input";
import { controlClass, fieldHintClass, fieldLabelClass, LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { BanditsQuery } from "@wb/features/bandits/queries";
import { actionsId } from "@wb/features/schedules/components/list-row";
import { ArmField, armName, FactoryField, QueueField } from "@wb/features/schedules/components/run-fields";
import { CreateWebhookCommand, IntakeQueuesQuery, UpdateWebhookCommand, WebhooksListQuery } from "@wb/features/schedules/queries";
import { changesIn, freeName, isTaken, withFactory } from "@wb/features/schedules/run-target";
import {
  type Condition,
  HEADERS,
  newCondition,
  newWebhookDraft,
  type Place,
  placesOf,
  readWebhookDraft,
  TESTS,
  type WebhookDraft,
  WebhookDraftSchema,
  webhookDraftOf,
  webhookFieldsIn,
  webhookRestInWords,
  whatConditionLacks,
} from "@wb/features/schedules/webhook-draft";
import { obstacleInWords } from "@wb/features/schedules/webhook-words";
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
  const deleted = saved !== null && webhooks !== null && now === undefined;
  return {
    factory,
    names,
    suggestedName,
    answer: readWebhookDraft(draft, { factory, suggestedName, saved: deleted ? null : saved }),
    deleted,
    changedSince: saved !== null && now !== undefined && Object.keys(changesIn(webhookFieldsIn(saved), webhookFieldsIn(now))).length > 0,
  };
};

/** The first field of a condition, by its place. */
const ConditionPart = Html.ref("ConditionPart", "input");
const AddCondition = Html.ref("AddCondition", "button");

/** What to type as an app has it: no keyboard is to begin it with a capital or to put it right. */
const AS_TYPED = { autocapitalize: "off", autocomplete: "off", spellcheck: "false" } as const;

/** How a part of a call is named, for who has not done that before. */
const NAMING = "as its JSON names it, with a dot for one inside another: data.title";

/** Which part of a call each of these things is. */
const Places = <Msg>(h: Html.H<Msg>, opts: { readonly label: string; readonly text: string; readonly places: ReadonlyArray<Place>; readonly onChange: (key: string, path: string) => Msg }) =>
  opts.places.length === 0
    ? null
    : h.fieldset.class("min-w-0 space-y-2").children(
        h.legend.class(cn(fieldLabelClass, "mb-1.5")).children(opts.label),
        h.p.class(fieldHintClass).children(opts.text),
        h.div.class(cn("grid gap-4 pt-1", opts.places.length > 1 && "sm:grid-cols-2")).children(
          opts.places.map(({ key, label, about, path, fallback }) =>
            LabelledField(
              h,
              {
                // The form has fields of its own, and one of these may be called the same.
                key: `place ${key}`,
                label,
                hint: fallback === undefined ? about : [about === undefined ? null : h.span.class("block").children(about), h.span.class("block").children(`Without it a run is given "${fallback}"`)],
              },
              Input(h, { class: cn(controlClass, "font-mono"), props: { value: path }, onUpdate: ({ value }) => opts.onChange(key, value) }).attrs({ placeholder: "data.title", ...AS_TYPED }),
            ),
          ),
        ),
      );

/** One thing that a call has to say. */
const ConditionFields = <Msg>(h: Html.H<Msg>, opts: { readonly condition: Condition; readonly index: number; readonly onChange: (condition: Condition) => Msg; readonly onRemove: Msg }) => {
  const { condition, index, onChange } = opts;
  const lacks = whatConditionLacks(condition);
  const typed = (value: string, label: string, example: string, onUpdate: (event: { readonly value: string }) => Msg) =>
    Input(h, { class: cn(controlClass, "font-mono"), props: { value }, onUpdate }).attrs({ "aria-label": label, placeholder: example, ...AS_TYPED });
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
  opts: {
    readonly conditions: ReadonlyArray<Condition>;
    /** Whether how a part is named is said already, in the part of the form before this one. */
    readonly isNamingSaid: boolean;
    readonly onChange: (conditions: ReadonlyArray<Condition>) => Msg;
    readonly onAdd: Msg;
    readonly onRemove: (index: number) => Msg;
  },
) => {
  const { conditions, isNamingSaid, onChange } = opts;
  const none = conditions.length === 0;
  return h.fieldset.class("min-w-0 space-y-2").children(
    h.legend.class(cn(fieldLabelClass, "mb-1.5")).children("Which calls start a run"),
    h.p.class(fieldHintClass).children(
      none
        ? "Every call starts a run. With a condition only some do, such as those whose event is post.published."
        : `Only those for which this holds.${isNamingSaid ? "" : ` Name each part of the call ${NAMING}.`}`,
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
  model: Schema.Struct({
    draft: WebhookDraftSchema,
    restOpen: Schema.Boolean,
    busy: Schema.Boolean,
    /** Why it was not saved, until something is changed. */
    refusal: Schema.NullOr(Schema.String),
  }),
  message: Message,
  events: WebhookFormEvents,
  queries: {
    webhooks: { query: WebhooksListQuery, args: () => ({}) },
    factories: { query: FactoriesQuery, args: () => ({}) },
    bandits: { query: BanditsQuery, args: () => ({}) },
    queues: { query: IntakeQueuesQuery, args: () => ({}) },
  },
}).make({
  init: ({ props: { saved } }) => ({ draft: saved === null ? newWebhookDraft : webhookDraftOf(saved), restOpen: false, busy: false, refusal: null }),
  update: {
    Changed: ($, { change: changed }) => $.evolve({ draft: { ...$.model.draft, ...changed }, refusal: null }),
    AddedCondition: ($) => {
      const { conditions } = $.model.draft;
      return $.evolve({ draft: { ...$.model.draft, conditions: [...conditions, newCondition] }, refusal: null }).run(HtmlCommand.focus(ConditionPart.at(conditions.length), () => Component.noop));
    },
    RemovedCondition: ($, { index }) =>
      $.evolve({ draft: { ...$.model.draft, conditions: $.model.draft.conditions.filter((_, at) => at !== index) }, refusal: null }).run(HtmlCommand.focus(AddCondition, () => Component.noop)),
    PickedFactory: ($, { factoryId }) => $.evolve({ draft: withFactory($.model.draft, factoryId, $.props.saved), refusal: null }),
    ToggledRest: ($, { open }) => $.evolve({ restOpen: open }),
    Submitted: ($) => {
      const { saved } = $.props;
      const { answer, deleted } = subject({ saved, draft: $.model.draft }, { factories: lastLoaded($.queries.factories) ?? [], webhooks: lastLoaded($.queries.webhooks) });
      if (!answer.ok || $.model.busy) return $;
      if (saved === null || deleted) {
        return $.evolve({ busy: true, refusal: null }).run(
          CreateWebhookCommand.make({ ...answer.fields, ...answer.headers }).pipe(ends(({ trigger, signingSecretOnce }) => Message.Created({ webhook: trigger, secret: signingSecretOnce }))),
        );
      }
      const changes = changesIn(webhookFieldsIn(saved), answer.fields);
      if (Object.keys(changes).length === 0) return $.emit(WebhookFormEvents.Closed());
      return $.evolve({ busy: true, refusal: null }).run(UpdateWebhookCommand.make({ triggerId: saved.id, ...changes }).pipe(ends(({ trigger }) => Message.Saved({ name: trigger.name }))));
    },
    Created: ($, created) => $.emit(WebhookFormEvents.Created(created)),
    Saved: ($, { name }) => $.send(ToastProvider, toast.success({ id: "webhook-saved", title: `Saved "${name}"` })).emit(WebhookFormEvents.Closed()),
    NotSaved: ($, { why }) => $.evolve({ busy: false, refusal: why }),
    // It stays until there is an answer: the secret of a new one comes only with that, and nobody would hear that one was not saved.
    Closed: ($) => ($.model.busy ? $ : $.emit(WebhookFormEvents.Closed())),
  },
  view: (h, { draft, restOpen, busy, refusal }) => {
    const { saved } = h.props;
    const factories = lastLoaded(h.queries.factories);
    const { factory, names, suggestedName, answer, deleted, changedSince } = subject({ saved, draft }, { factories: factories ?? [], webhooks: lastLoaded(h.queries.webhooks) });
    const factoryId = draft.factoryId || (factory?.id ?? "");
    const name = draft.name ?? suggestedName;
    const arms = lastLoaded(h.queries.bandits)?.arms ?? [];
    const isNew = saved === null || deleted;
    const places = placesOf(draft, factory);
    const needed = places.filter(({ isNeeded }) => isNeeded);
    const placed = (key: string, path: string) => change({ places: { ...draft.places, [key]: path } });
    const obstacle = saved === null ? undefined : obstacleInWords(saved, factories?.find(({ id }) => id === saved.factoryId)?.inputFields ?? []);
    const notice = deleted
      ? "This webhook was deleted while the form was open. You can create it again from what is here, with a new address and secret."
      : changedSince
        ? "This webhook was changed while the form was open. What you leave alone here stays as it is there."
        : obstacle && `${obstacle.text}. Every call is refused until that is put right.`;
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
          footer: FormFooter(h, {
            lacks,
            refusal: refusal && `It was not saved. ${refusal}`,
            onCancel: Message.Closed(),
            send: busy ? "Saving..." : deleted ? "Create it again" : isNew ? "Create webhook" : "Save",
            canSend: factories !== null && answer.ok,
            busy,
          }),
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
          Places(h, {
            label: "Where a call has what a run needs",
            text: `Name each part of the call ${NAMING}. A call without it is refused.`,
            places: needed,
            onChange: placed,
          }),
          Conditions(h, {
            conditions: draft.conditions,
            isNamingSaid: needed.length > 0,
            onChange: (conditions) => change({ conditions }),
            onAdd: Message.AddedCondition(),
            onRemove: (index) => Message.RemovedCondition({ index }),
          }),
          Fold(
            h,
            {
              label: "More options",
              summary: webhookRestInWords(draft, { armName: armName(arms, { factoryId, armId: draft.armId }), isNew, factory }),
              open: restOpen,
              onToggle: ({ open }) => Message.ToggledRest({ open }),
            },
            h.div.class("space-y-5").children(
              h.div.class("grid gap-4 sm:grid-cols-2").children(
                QueueField(h, { queues: lastLoaded(h.queries.queues), queueId: draft.queueId, onPick: (queueId) => change({ queueId }) }),
                ArmField(h, { arms, factoryId, armId: draft.armId, onPick: (armId) => change({ armId }) }),
                ...(isNew
                  ? [
                      LabelledField(
                        h,
                        { label: "Header of the signature", hint: "GitHub sends X-Hub-Signature-256" },
                        Input(h, { class: cn(controlClass, "font-mono"), props: { value: draft.signatureHeader }, onUpdate: ({ value }) => change({ signatureHeader: value }) }).attrs({ placeholder: HEADERS.signatureHeader, ...AS_TYPED }),
                      ),
                      LabelledField(
                        h,
                        { label: "Header of the call's number", hint: "By which a call that comes twice is known. GitHub sends X-GitHub-Delivery" },
                        Input(h, { class: cn(controlClass, "font-mono"), props: { value: draft.idempotencyHeader }, onUpdate: ({ value }) => change({ idempotencyHeader: value }) }).attrs({ placeholder: HEADERS.idempotencyHeader, ...AS_TYPED }),
                      ),
                    ]
                  : []),
              ),
              Places(h, {
                label: "Where a call has the rest",
                text: "A run can do without these. Nothing is read for one that is left empty.",
                places: places.filter(({ isNeeded }) => !isNeeded),
                onChange: placed,
              }),
            ),
          ),
        ),
      ),
    );
  },
});
