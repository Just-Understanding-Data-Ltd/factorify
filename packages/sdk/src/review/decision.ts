/** The reviewer's answer: tags, a note, and the buttons with their keys. */
import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";
import { AnnotationDataSchema } from "../protocol";
import { type LOOKS, Press, Section, Ticks, toggled } from "./controls";
import { ReviewEvents, ReviewProps } from "./page";
import { isFilledIn } from "./values";

const AnswerSchema = Schema.Literals(["Approved", "Rejected", "SentBack", "Noted", "Skipped"]);

const Message = UiSchema.TaggedEnum({
  ToggledTag: { tag: Schema.String },
  UpdatedNote: { note: Schema.String },
  ChoseStep: { step: Schema.String },
  /** Pressed a button or its key. */
  Answered: { answer: AnswerSchema },
});

interface Choice {
  readonly answer: typeof AnswerSchema.Type;
  readonly label: string;
  readonly key: string;
  readonly look: keyof typeof LOOKS;
}

/** How this run can be judged: an answer to its review, a verdict once it has ended, and until then not at all. */
const choicesOf = ({ review, run }: ReviewProps): ReadonlyArray<Choice> => {
  if (!review && !run.ended) return [];
  const [good, bad] = review ? ["Approve", "Reject"] : ["Good", "Bad"];
  const back: Choice = { answer: "SentBack", label: "Send back", key: "r", look: "plain" };
  return [
    { answer: "Approved", label: good, key: "g", look: "good" },
    ...(review && review.steps.length > 0 ? [back] : []),
    { answer: "Rejected", label: bad, key: "b", look: "bad" },
  ];
};

/** The step the run goes back to: the one that was chosen, as long as the review offers it, or else the one the review names. */
const stepBackTo = ({ review }: ReviewProps, chosen: string | null): string | null =>
  chosen !== null && review?.steps.includes(chosen) ? chosen : (review?.sendsBackTo ?? null);

const NoteField = Html.ref("Decision.note", "textarea");
const FIELD = "w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

/**
 * What the reviewer says, for any page:
 *
 * ```ts
 * Decision(h, { props: { ...h.props, data: { likeness: model.likeness } }, onEmit: (event) => Message.Decided({ event }) })
 * ```
 *
 * `data` holds the page's own fields. They go with every answer. A page that has the reviewer pick the step itself
 * offers only that one: `review: { ...review, steps: [step], sendsBackTo: step }`.
 */
export const Decision = Html.component({
  name: "Decision",
  props: Schema.Struct({ ...ReviewProps.fields, data: Schema.optional(AnnotationDataSchema) }),
  model: Schema.Struct({
    tags: Schema.Array(Schema.String),
    note: Schema.String,
    /** The step to send the run back to; null for the one the review names. */
    to: Schema.NullOr(Schema.String),
    /** Tried to send the run back without saying why. */
    saidNothing: Schema.Boolean,
  }),
  message: Message,
  events: ReviewEvents,
}).make({
  init: () => ({ tags: [], note: "", to: null, saidNothing: false }),
  update: {
    ToggledTag: ($, { tag }) => $.evolve({ tags: (tags) => toggled(tags, tag), saidNothing: false }),
    UpdatedNote: ($, { note }) => $.evolve({ note, saidNothing: false }),
    ChoseStep: ($, { step }) => $.evolve({ to: step }),
    Answered: ($, { answer }) => {
      const { data, sending } = $.props;
      if (sending) return $.model;
      if (answer === "Skipped") return $.emit(ReviewEvents.Skipped());
      const { tags } = $.model;
      const note = $.model.note.trim();
      const remarks = { ...(note ? { note } : {}), ...(tags.length > 0 ? { tags } : {}), ...(data ? { data } : {}) };
      if (answer === "Approved" || answer === "Rejected") return $.emit(ReviewEvents[answer](remarks));
      if (!isFilledIn(remarks)) return $.evolve({ saidNothing: true }).run(HtmlCommand.Focus.make({ ref: NoteField }).pipe(Command.asNoop));
      const to = stepBackTo($.props, $.model.to);
      return $.emit(answer === "Noted" ? ReviewEvents.Noted(remarks) : ReviewEvents.SentBack({ ...(to ? { to } : {}), ...remarks }));
    },
  },
  subscriptions: ({ props }) => [
    HtmlSubscription.shortcuts(
      props.sending ? [] : [...choicesOf(props), { answer: "Skipped", key: "n" } as const].map(({ answer, key }) => ({ key, message: Message.Answered({ answer }) })),
    ),
  ],
  view: (h, model) => {
    const { data = {}, review, sending, settings } = h.props;
    const choices = choicesOf(h.props);
    const key = (name: string) => h.kbd.class("ml-1.5 text-xs opacity-60 pointer-coarse:hidden").children(name.toUpperCase());
    return Section(h, "Your verdict").children(
      choices.length === 0 && h.p.children("This run is still being made, so it can't be judged yet. You can leave a note."),
      settings.quickTags.length > 0 && Ticks(h, { label: "Tags", of: settings.quickTags, ticked: model.tags, onToggle: (tag) => Message.ToggledTag({ tag }) }),
      h.label.class("block space-y-1").children(
        h.span.class("text-xs text-muted-foreground").children("Note"),
        h.textarea.ref(NoteField).attr("rows", "3").class(FIELD).value(model.note).on("input", ({ value }) => Message.UpdatedNote({ note: value })),
      ),
      model.saidNothing && h.p.attr("role", "alert").class("text-rose-400").children("Say what should change first, in a note or with a tag."),
      choices.length > 0 &&
        h.div.class("flex gap-2 *:min-h-11 *:flex-1").children(
          choices.map(({ answer, label, look, key: shortcut }) =>
            Press(h, { look, disabled: sending }).key(answer).attr("aria-keyshortcuts", shortcut).on("click", Message.Answered({ answer })).children(label, key(shortcut)),
          ),
        ),
      review &&
        review.steps.length > 0 &&
        h.label.class("flex items-center gap-2 text-xs text-muted-foreground").children(
          h.span.children("Goes back to"),
          h.select
            .class("min-w-0 flex-1 rounded-lg border border-input bg-transparent px-2 py-1 text-foreground")
            .value(stepBackTo(h.props, model.to) ?? "")
            .on("change", ({ value }) => Message.ChoseStep({ step: value }))
            .children(review.steps.map((step) => h.option.key(step).attr("value", step).class("bg-[Canvas] text-[CanvasText]").children(step))),
        ),
      h.div.class("flex justify-between gap-2").children(
        Press(h, { look: "quiet", disabled: sending || !isFilledIn([model.tags, model.note.trim(), data]) })
          .on("click", Message.Answered({ answer: "Noted" }))
          .children("Save without deciding"),
        Press(h, { look: "quiet", disabled: sending }).attr("aria-keyshortcuts", "n").on("click", Message.Answered({ answer: "Skipped" })).children("Skip", key("n")),
      ),
    );
  },
});
