/** The settings of a factory's review page, and where the page itself is written. */
import { ReviewModeSchema, ReviewSettingsSchema } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Dialog, FormFooter } from "@wb/components/ui/dialog";
import { Input } from "@wb/components/ui/input";
import { CheckField, fieldHintClass, LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { NullableString } from "@wb/lib/field-schemas";
import { ResetReviewSettingsCommand, SaveReviewSettingsCommand } from "@wb/features/review/queries";
import { answeredBy } from "@wb/lib/results";

const MODES: Readonly<Record<typeof ReviewModeSchema.Type, string>> = {
  single: "One result at a time",
  "blind-comparison": "Two results at once, without saying which is which",
};

const Message = UiSchema.TaggedEnum({
  PickedMode: { value: Schema.String },
  ToggledAutoPlay: {},
  ToggledAutoAdvance: {},
  UpdatedTags: { value: Schema.String },
  ClickedSave: {},
  ClickedReset: {},
  ClickedClose: {},
  Saved: { title: Schema.String },
  NotSaved: { why: Schema.String },
});
const ends = answeredBy((why) => Message.NotSaved({ why }));

export const ReviewSettingsFormEvents = UiSchema.TaggedEnum({ Closed: {} });

const tagsIn = (text: string) => [...new Set(text.split(",").map((tag) => tag.trim()).filter(Boolean))];

export const ReviewSettingsForm = Html.component({
  name: "ReviewSettingsForm",
  props: Schema.Struct({
    factoryId: Schema.String,
    settings: ReviewSettingsSchema,
    /** The file of the page in use; null for the standard page. */
    page: NullableString,
  }),
  model: Schema.Struct({ mode: ReviewModeSchema, autoPlay: Schema.Boolean, autoAdvance: Schema.Boolean, tags: Schema.String, saving: Schema.Boolean, refusal: NullableString }),
  message: Message,
  events: ReviewSettingsFormEvents,
}).make({
  init: ({ props: { settings } }) => ({ mode: settings.mode, autoPlay: settings.autoPlay, autoAdvance: settings.autoAdvance, tags: settings.quickTags.join(", "), saving: false, refusal: null }),
  update: {
    PickedMode: ($, { value }) => $.evolve({ mode: (now) => ReviewModeSchema.literals.find((mode) => mode === value) ?? now }),
    ToggledAutoPlay: ($) => $.evolve({ autoPlay: (on) => !on }),
    ToggledAutoAdvance: ($) => $.evolve({ autoAdvance: (on) => !on }),
    UpdatedTags: ($, { value }) => $.evolve({ tags: value }),
    ClickedSave: ($) => {
      const { autoAdvance, autoPlay, mode, tags } = $.model;
      return $.evolve({ saving: true, refusal: null }).run(
        SaveReviewSettingsCommand.make({ factoryId: $.props.factoryId, settings: { mode, autoAdvance, autoPlay, quickTags: tagsIn(tags) } }).pipe(ends(() => Message.Saved({ title: "Page settings saved" }))),
      );
    },
    ClickedReset: ($) =>
      $.evolve({ saving: true, refusal: null }).run(ResetReviewSettingsCommand.make({ factoryId: $.props.factoryId }).pipe(ends(() => Message.Saved({ title: "Page settings are the factory's own again" })))),
    ClickedClose: ($) => $.emit(ReviewSettingsFormEvents.Closed()),
    Saved: ($, { title }) => $.send(ToastProvider, toast.success({ id: "review-settings", title })).emit(ReviewSettingsFormEvents.Closed()),
    NotSaved: ($, { why }) => $.evolve({ saving: false, refusal: `They were not saved. ${why}` }),
  },
  view: (h, model) => {
    const { factoryId, page } = h.props;
    const code = (text: string) => h.code.class("break-all font-mono text-foreground").children(text);
    return h.div.children(
      Dialog(
        h,
        {
          title: "Page settings",
          class: "max-w-lg",
          onClose: Message.ClickedClose(),
          onSubmit: Message.ClickedSave(),
          footer: FormFooter(h, {
            send: "Save",
            canSend: !model.saving,
            refusal: model.refusal,
            reset: { label: "Back to the factory's own", onReset: Message.ClickedReset() },
            onCancel: Message.ClickedClose(),
          }),
        },
        h.div.class("space-y-5").children(
          LabelledField(
            h,
            { label: "What you are shown", hint: "Two of the same title are compared when both wait. One without another is still reviewed by itself." },
            NativeSelect(h, { class: "w-full", value: model.mode, onChange: ({ value }) => Message.PickedMode({ value }) }).children(
              nativeSelectOptions(h, ReviewModeSchema.literals.map((value) => ({ value, label: MODES[value] }))),
            ),
          ),
          h.div.class("space-y-2").children(
            CheckField(h, { label: "Play films and sounds by themselves", checked: model.autoPlay, onToggle: Message.ToggledAutoPlay() }),
            CheckField(h, { label: "Go on to the next run after an answer", checked: model.autoAdvance, onToggle: Message.ToggledAutoAdvance() }),
          ),
          LabelledField(
            h,
            { label: "Tags to add with one click", hint: "With commas between them." },
            Input(h, { props: { value: model.tags }, onUpdate: ({ value }) => Message.UpdatedTags({ value }) }).attr("placeholder", "too long, great opening"),
          ),
          h.p.class(fieldHintClass).children(
            ...(page === null
              ? ["These runs are reviewed on the standard page. To give the factory its own, write ", code(`verticals/<name>/review/${factoryId}.ts`), " and build the workbench again."]
              : ["These runs are reviewed on ", code(page), "."]),
          ),
        ),
      ),
    );
  },
});
