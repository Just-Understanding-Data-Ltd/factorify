/** The reviewer's answer: tags, a note, pictures and films, and the buttons with their keys. */
import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";
import { AnnotationDataSchema, ATTACHMENT_TYPES, MAX_REVIEW_ATTACHMENTS } from "../protocol";
import { Attached } from "./attachments";
import { KeyHint, Labelled, LOOKS, NoteBox, Press, Section, Ticks, toggled } from "./controls";
import { ReviewEvents, ReviewProps } from "./page";
import { isFilledIn, remarksOf } from "./values";

const AnswerSchema = Schema.Literals(["Approved", "Rejected", "SentBack", "Noted", "Skipped"]);

/**
 * What a page does for the reviewer, as its surface asked: writes the note, picks the step to go back to, or presses a
 * key of the verdict. The reviewer can change the first two. One with a higher `turn` is done again, also when it asks the same.
 */
export const AskedSchema = Schema.Struct({ turn: Schema.Int, note: Schema.optional(Schema.String), to: Schema.optional(Schema.String), key: Schema.optional(Schema.String) });

const Message = UiSchema.TaggedEnum({
  ToggledTag: { tag: Schema.String },
  UpdatedNote: { note: Schema.String },
  ChoseStep: { step: Schema.String },
  /** Pressed a button or its key. */
  Answered: { answer: AnswerSchema },
  /** The page did something for the reviewer. */
  Asked: { asked: AskedSchema },
  DraggedOver: { over: Schema.Boolean },
  PickedFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  RemovedFile: { artifactId: Schema.String },
});

interface Choice {
  readonly answer: typeof AnswerSchema.Type;
  readonly label: string;
  readonly key: string;
  readonly look: keyof typeof LOOKS;
}

/** How this run can be judged: at its review, or once it has ended. Only one that waits can go back. */
const choicesOf = ({ review, run }: ReviewProps): ReadonlyArray<Choice> => {
  if (!review && !run.ended) return [];
  const back: Choice = { answer: "SentBack", label: "Send back", key: "r", look: "plain" };
  return [
    { answer: "Approved", label: "Approve", key: "g", look: "good" },
    ...(review && review.steps.length > 0 ? [back] : []),
    { answer: "Rejected", label: "Reject", key: "b", look: "bad" },
  ];
};

/** The keys that answer now. None does while an answer is on its way, and only going on does while files are. */
const keysOf = (props: ReviewProps): ReadonlyArray<Pick<Choice, "answer" | "key">> => {
  if (props.sending) return [];
  const skip = { answer: "Skipped", key: "n" } as const;
  return props.attaching ? [skip] : [...choicesOf(props), skip];
};

/** The step the run goes back to: the one that was chosen, as long as the review offers it, or else the one the review names. */
const stepBackTo = ({ review }: ReviewProps, chosen: string | null): string | null =>
  chosen !== null && review?.steps.includes(chosen) ? chosen : (review?.sendsBackTo ?? null);

const isAttachable = ({ type }: File): boolean => ATTACHMENT_TYPES.some((allowed) => allowed === type);

const NoteField = Html.ref("Decision.note", "textarea");

const ATTACH = "Attach images or videos";

/**
 * What the reviewer says, for any page:
 *
 * ```ts
 * Decision(h, { props: { ...h.props, data: { likeness: model.likeness } }, onEmit: (event) => Message.Decided({ event }) })
 * ```
 *
 * `data` holds the page's own fields. They go with every answer. A page that has the reviewer pick the step itself
 * offers only that one: `review: { ...review, steps: [step], sendsBackTo: step }`.
 *
 * Pictures and films are picked or dropped here. The page hands the events on as it does an answer, the workbench
 * uploads the files, and they come back as `attachments` of the props, to go with the answer.
 */
export const Decision = Html.component({
  name: "Decision",
  props: Schema.Struct({ ...ReviewProps.fields, data: Schema.optional(AnnotationDataSchema), asked: Schema.optional(AskedSchema) }),
  model: Schema.Struct({
    tags: Schema.Array(Schema.String),
    note: Schema.String,
    /** The step to send the run back to; null for the one the review names. */
    to: Schema.NullOr(Schema.String),
    /** Tried to send the run back without saying why. */
    saidNothing: Schema.Boolean,
    /** Files are dragged over it. */
    isOver: Schema.Boolean,
    /** How many of the files last picked were not attached: they are no pictures or films, or more than an answer takes. */
    leftOut: Schema.Int,
  }),
  message: Message,
  events: ReviewEvents,
}).make({
  init: ({ props: { asked } }) => ({ tags: [], note: asked?.note ?? "", to: asked?.to ?? null, saidNothing: false, isOver: false, leftOut: 0 }),
  onPropsChange: ({ asked }, before) => (asked !== undefined && asked.turn !== before.asked?.turn ? Message.Asked({ asked }) : undefined),
  update: ($, message) => {
    const { attachments, attaching, data, sending } = $.props;
    const answered = (answer: typeof AnswerSchema.Type) => {
      if (sending) return $.model;
      if (answer === "Skipped") return $.emit(ReviewEvents.Skipped());
      // What is still on its way would not go with the answer.
      if (attaching) return $.model;
      const remarks = remarksOf($.model, data, attachments);
      if (answer === "Approved" || answer === "Rejected") return $.emit(ReviewEvents[answer](remarks));
      if (!isFilledIn(remarks)) return $.evolve({ saidNothing: true }).run(HtmlCommand.Focus.make({ ref: NoteField }).pipe(Command.asNoop));
      const to = stepBackTo($.props, $.model.to);
      return $.emit(answer === "Noted" ? ReviewEvents.Noted(remarks) : ReviewEvents.SentBack({ ...(to ? { to } : {}), ...remarks }));
    };
    return Message.match(message, {
      ToggledTag: ({ tag }) => $.evolve({ tags: (tags) => toggled(tags, tag), saidNothing: false }),
      UpdatedNote: ({ note }) => $.evolve({ note, saidNothing: false }),
      ChoseStep: ({ step }) => $.evolve({ to: step }),
      Answered: ({ answer }) => answered(answer),
      Asked: ({ asked: { note, to, key } }) => {
        const pressed = key === undefined ? undefined : keysOf($.props).find((choice) => choice.key === key);
        if (pressed) return answered(pressed.answer);
        return $.evolve({ ...(note === undefined ? {} : { note, saidNothing: false }), ...(to === undefined ? {} : { to }) });
      },
      DraggedOver: ({ over }) => $.evolve({ isOver: over }),
      PickedFiles: ({ files }) => {
        if (sending || attaching || files.length === 0) return $.evolve({ isOver: false });
        const kept = files.filter(isAttachable).slice(0, Math.max(MAX_REVIEW_ATTACHMENTS - attachments.length, 0));
        const step = $.evolve({ isOver: false, leftOut: files.length - kept.length, saidNothing: false });
        return kept.length === 0 ? step : step.emit(ReviewEvents.Attached({ files: kept }));
      },
      RemovedFile: ({ artifactId }) => (sending ? $.model : $.emit(ReviewEvents.Detached({ artifactId }))),
    });
  },
  subscriptions: ({ props }) => [HtmlSubscription.shortcuts(keysOf(props).map(({ answer, key }) => ({ key, message: Message.Answered({ answer }) })))],
  view: (h, model) => {
    const { attachments, attaching, data, review, run, sending, settings } = h.props;
    const choices = choicesOf(h.props);
    const busy = sending || attaching;
    return Section(h, "Your verdict")
      .class("relative")
      .attr("data-decision", "")
      .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
      .on("dragenter", () => Message.DraggedOver({ over: true }))
      .on("dragleave", () => Message.DraggedOver({ over: false }))
      .on("drop", ({ files }) => Message.PickedFiles({ files }))
      .children(
        model.isOver &&
          h.div
            .class("pointer-events-none absolute inset-1 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-primary/60 bg-card/95 text-sm font-medium")
            .children("Drop images or videos to attach them"),
        choices.length === 0 && h.p.children("This run is still being made, so it can't be judged yet. You can leave a note."),
        run.ended && run.status !== "passed" && h.p.class("text-muted-foreground").children("This run ended without passing. Your verdict is kept, but does not change that."),
        settings.quickTags.length > 0 && Ticks(h, { label: "Tags", of: settings.quickTags, ticked: model.tags, onToggle: (tag) => Message.ToggledTag({ tag }) }),
        // By its key it stays the same field when the words above it come or go. Another one would not have the focus, and the next letter of the note would be a shortcut.
        Labelled(h, "Note").key("note").children(NoteBox(h, model.note).ref(NoteField).on("input", ({ value }) => Message.UpdatedNote({ note: value }))),
        // An answer on its way holds them as they are.
        attachments.length > 0 && Attached(h, attachments, sending ? undefined : (artifactId) => Message.RemovedFile({ artifactId })),
        h.div.key("attach").class("flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground").children(
          h.label
            .class(`inline-flex min-h-8 cursor-pointer items-center rounded-lg border px-2.5 py-1 transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/50 ${LOOKS.plain}`, busy && "pointer-events-none opacity-50")
            .children(
              attaching ? "Uploading..." : ATTACH,
              h.input
                .attrs({ type: "file", accept: ATTACHMENT_TYPES.join(","), multiple: "", "aria-label": ATTACH })
                .value("")
                .disabled(busy)
                .class("sr-only")
                .on("change", ({ files }) => Message.PickedFiles({ files })),
            ),
          h.span.children("or drop them here"),
        ),
        model.saidNothing
          ? h.p.attr("role", "alert").class("text-rose-400").children("Say what should change first, in a note, with a tag or with a picture.")
          : model.leftOut > 0 &&
            h.p
              .attr("role", "alert")
              .class("text-rose-400")
              .children(`${model.leftOut === 1 ? "One file was" : `${model.leftOut} files were`} left out. An answer takes up to ${MAX_REVIEW_ATTACHMENTS} pictures (PNG, JPEG, WebP) and films (MP4, WebM).`),
        choices.length > 0 &&
          h.div.class("flex gap-2 *:min-h-11 *:flex-1").children(
            choices.map(({ answer, label, look, key: shortcut }) =>
              Press(h, { look, disabled: busy })
                .key(answer)
                .attrs({ "aria-keyshortcuts": shortcut, ...(attaching ? { title: "Wait until the files are uploaded" } : {}) })
                .on("click", Message.Answered({ answer }))
                .children(label, KeyHint(h, shortcut)),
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
          Press(h, { look: "quiet", disabled: busy || !isFilledIn(remarksOf(model, data, attachments)) })
            .on("click", Message.Answered({ answer: "Noted" }))
            .children("Save without deciding"),
          Press(h, { look: "quiet", disabled: sending }).attr("aria-keyshortcuts", "n").on("click", Message.Answered({ answer: "Skipped" })).children("Skip", KeyHint(h, "n")),
        ),
      );
  },
});
