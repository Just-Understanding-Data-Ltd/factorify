/** The settings of a factory's review page, and where the page itself is written. */
import { ReviewModeSchema, ReviewSettingsSchema } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { SelectField, TextField } from "@wb/components/ui/form-field";
import { FormModal } from "@wb/components/ui/form-modal";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { NullableString } from "@wb/domain/field-schemas";
import { Settings2Icon } from "@wb/lib/icons";
import { answeredBy, ResetReviewSettingsCommand, SaveReviewSettingsCommand } from "@wb/queries";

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
  model: Schema.Struct({ mode: ReviewModeSchema, autoPlay: Schema.Boolean, autoAdvance: Schema.Boolean, tags: Schema.String, saving: Schema.Boolean }),
  message: Message,
  events: ReviewSettingsFormEvents,
}).make({
  init: ({ props: { settings } }) => ({ mode: settings.mode, autoPlay: settings.autoPlay, autoAdvance: settings.autoAdvance, tags: settings.quickTags.join(", "), saving: false }),
  update: {
    PickedMode: ($, { value }) => $.evolve({ mode: (now) => ReviewModeSchema.literals.find((mode) => mode === value) ?? now }),
    ToggledAutoPlay: ($) => $.evolve({ autoPlay: (on) => !on }),
    ToggledAutoAdvance: ($) => $.evolve({ autoAdvance: (on) => !on }),
    UpdatedTags: ($, { value }) => $.evolve({ tags: value }),
    ClickedSave: ($) => {
      const { autoAdvance, autoPlay, mode, tags } = $.model;
      return $.evolve({ saving: true }).run(
        SaveReviewSettingsCommand.make({ factoryId: $.props.factoryId, settings: { mode, autoAdvance, autoPlay, quickTags: tagsIn(tags) } }).pipe(ends(() => Message.Saved({ title: "Page settings saved" }))),
      );
    },
    ClickedReset: ($) =>
      $.evolve({ saving: true }).run(ResetReviewSettingsCommand.make({ factoryId: $.props.factoryId }).pipe(ends(() => Message.Saved({ title: "Page settings are the factory's own again" })))),
    ClickedClose: ($) => $.emit(ReviewSettingsFormEvents.Closed()),
    Saved: ($, { title }) => $.send(ToastProvider, toast.success({ id: "review-settings", title })).emit(ReviewSettingsFormEvents.Closed()),
    NotSaved: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-settings", title: "Page settings not saved", description: why })).evolve({ saving: false }),
  },
  view: (h, model) => {
    const { factoryId, page } = h.props;
    const checkbox = (label: string, checked: boolean, message: typeof Message.Type) =>
      h.label.class("flex cursor-pointer items-center gap-2 text-xs").children(
        h.input.attr("type", "checkbox").prop("checked", checked).class("accent-sky-500").on("change", message),
        h.span.children(label),
      );
    const code = (text: string) => h.code.class("break-all font-mono text-foreground").children(text);
    return h.div.children(
      FormModal(h, {
        open: true,
        title: "Page settings",
        subtitle: factoryId,
        icon: Settings2Icon,
        maxWidthClass: "max-w-lg",
        onClose: Message.ClickedClose(),
        body: h.div.class("space-y-4").children(
          h.div.class("space-y-1").children(
            SelectField(h, {
              label: "What you are shown",
              value: model.mode,
              options: ReviewModeSchema.literals.map((value) => ({ value, label: MODES[value] })),
              onChange: ({ value }) => Message.PickedMode({ value }),
            }),
            h.p.class("text-xs text-muted-foreground").children("Two of the same title are compared when both wait. One without another is still reviewed by itself."),
          ),
          checkbox("Play films and sounds by themselves", model.autoPlay, Message.ToggledAutoPlay()),
          checkbox("Go on to the next run after an answer", model.autoAdvance, Message.ToggledAutoAdvance()),
          TextField(h, { label: "Tags to add with one click, with commas between them", value: model.tags, placeholder: "too long, great opening", onChange: ({ value }) => Message.UpdatedTags({ value }) }),
          h.p.class("text-xs text-muted-foreground").children(
            ...(page === null
              ? ["These runs are reviewed on the standard page. To give the factory its own, write ", code(`verticals/<name>/review/${factoryId}.ts`), " and build the workbench again."]
              : ["These runs are reviewed on ", code(page), "."]),
          ),
        ),
        footer: h.div.class("flex w-full items-center justify-between gap-2").children(
          Button(h, { variant: "ghost", size: "sm", props: { disabled: model.saving } }).on("click", Message.ClickedReset()).children("Back to the factory's own"),
          Button(h, { size: "sm", props: { disabled: model.saving } }).on("click", Message.ClickedSave()).children("Save"),
        ),
      }),
    );
  },
});
