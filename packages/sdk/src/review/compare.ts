/**
 * Comparing two results without being told which is which. A factory's page for it stands beside its review page,
 * in the same file:
 *
 * ```ts
 * export const compare = comparePage(FilmComparison); // takes CompareProps, emits CompareEvents
 * ```
 */
import { Schema, Struct } from "effect";
import { type Component, UiSchema, type View } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";
import { AnnotationDataSchema, ComparisonSchema, PreferenceSchema, RemarksSchema, type Side, SideSchema } from "../protocol";
import { KeyHint, Labelled, NoteBox, Press, Section, Ticks, toggled } from "./controls";
import { Media } from "./media";
import { isFilledIn, remarksOf, Value } from "./values";

/** What a comparison page is given. Nothing in it says which run is on which side. */
export const CompareProps = Schema.Struct({
  ...ComparisonSchema.mapFields(Struct.omit(["outcome"])).fields,
  /** An answer is on its way, so another would be too many. */
  sending: Schema.Boolean,
});
export type CompareProps = typeof CompareProps.Type;

/** What a comparison page can answer. */
export const CompareEvents = UiSchema.TaggedEnum({
  /** Which is better, with what the reviewer says of each. It is final: they are told which is which right after. */
  Answered: { better: PreferenceSchema, a: Schema.optional(RemarksSchema), b: Schema.optional(RemarksSchema) },
  /** Goes on without an answer. */
  Skipped: {},
});
export type CompareEvent = typeof CompareEvents.Type;

/** What a review file exports as `compare`. */
export class ComparePage {
  constructor(readonly component: Component.Mountable<CompareProps, CompareEvent>) {}
}

/** Makes a component the comparison page of its file: `export const compare = comparePage(...)`. */
export const comparePage = (component: Component.Mountable<CompareProps, CompareEvent>): ComparePage => new ComparePage(component);

/** Draws something for each of the two, next to each other: `Sides(h, (side) => Media(h, h.props[side]))`. On a phone the second is slid into view. */
export const Sides = <M>(h: Html.H<M>, show: (side: Side) => View.Input<M>) =>
  h.div.class("grid snap-x snap-mandatory auto-cols-[88%] grid-flow-col items-start gap-4 overflow-x-auto lg:auto-cols-fr").children(
    SideSchema.literals.map((side) =>
      h.section.key(side).attr("aria-label", side.toUpperCase()).class("min-w-0 snap-center space-y-2").children(h.h2.class("text-center font-semibold").children(side.toUpperCase()), show(side)),
    ),
  );

const CHOICES = [
  { better: "a", label: "A", key: "a" },
  { better: "same", label: "No difference", key: "s" },
  { better: "b", label: "B", key: "b" },
] as const;

const PreferenceMessage = UiSchema.TaggedEnum({
  ToggledTag: { side: SideSchema, tag: Schema.String },
  UpdatedNote: { side: SideSchema, note: Schema.String },
  /** Pressed a button or its key. */
  Chose: { better: PreferenceSchema },
  WentOn: {},
});

/**
 * Which of the two is better, for any page, with tags and a note for each:
 *
 * ```ts
 * Preference(h, { props: { ...h.props, data: { a: model.a, b: model.b } }, onEmit: (event) => Message.Decided({ event }) })
 * ```
 *
 * `data` holds the page's own fields of each. They go with every answer.
 */
export const Preference = Html.component({
  name: "Preference",
  props: Schema.Struct({ ...CompareProps.fields, data: Schema.optional(Schema.Struct({ a: AnnotationDataSchema, b: AnnotationDataSchema })) }),
  model: Schema.Struct({
    tags: Schema.Struct({ a: Schema.Array(Schema.String), b: Schema.Array(Schema.String) }),
    notes: Schema.Struct({ a: Schema.String, b: Schema.String }),
  }),
  message: PreferenceMessage,
  events: CompareEvents,
}).make({
  init: () => ({ tags: { a: [], b: [] }, notes: { a: "", b: "" } }),
  update: {
    ToggledTag: ($, { side, tag }) => $.evolve({ tags: (tags) => ({ ...tags, [side]: toggled(tags[side], tag) }) }),
    UpdatedNote: ($, { side, note }) => $.evolve({ notes: (notes) => ({ ...notes, [side]: note }) }),
    Chose: ($, { better }) => {
      const { data, sending } = $.props;
      if (sending) return $.model;
      const said = (side: Side) => remarksOf({ note: $.model.notes[side], tags: $.model.tags[side] }, data?.[side]);
      const [a, b] = [said("a"), said("b")];
      return $.emit(CompareEvents.Answered({ better, ...(isFilledIn(a) ? { a } : {}), ...(isFilledIn(b) ? { b } : {}) }));
    },
    WentOn: ($) => ($.props.sending ? $.model : $.emit(CompareEvents.Skipped())),
  },
  subscriptions: ({ props }) => [
    HtmlSubscription.shortcuts(
      props.sending ? [] : [...CHOICES.map(({ better, key }) => ({ key, message: PreferenceMessage.Chose({ better }) })), { key: "n", message: PreferenceMessage.WentOn() }],
    ),
  ],
  view: (h, model) => {
    const { sending, settings } = h.props;
    return Section(h, "Which is better?").children(
      h.div.class("flex gap-2 *:min-h-11 *:flex-1").children(
        CHOICES.map(({ better, key, label }) =>
          Press(h, { look: better === "same" ? "plain" : "chosen", disabled: sending })
            .key(better)
            .attr("aria-keyshortcuts", key)
            .on("click", PreferenceMessage.Chose({ better }))
            .children(label, key.toUpperCase() !== label && KeyHint(h, key)),
        ),
      ),
      h.div.class("grid gap-4 sm:grid-cols-2").children(
        SideSchema.literals.map((side) => {
          const name = side.toUpperCase();
          return h.div.key(side).class("space-y-2").children(
            Labelled(h, `Note on ${name}`).children(NoteBox(h, model.notes[side]).on("input", ({ value }) => PreferenceMessage.UpdatedNote({ side, note: value }))),
            settings.quickTags.length > 0 && Ticks(h, { label: `Tags for ${name}`, of: settings.quickTags, ticked: model.tags[side], onToggle: (tag) => PreferenceMessage.ToggledTag({ side, tag }) }),
          );
        }),
      ),
      h.div.class("text-right").children(
        Press(h, { look: "quiet", disabled: sending }).attr("aria-keyshortcuts", "n").on("click", PreferenceMessage.WentOn()).children("Skip", KeyHint(h, "n")),
      ),
    );
  },
});

const Message = UiSchema.TaggedEnum({ Decided: { event: CompareEvents } });

/** The comparison page of every factory that has none of its own. */
export const StandardComparison = Html.component({ name: "StandardComparison", props: CompareProps, model: Schema.Struct({}), message: Message, events: CompareEvents }).make({
  init: () => ({}),
  update: { Decided: ($, { event }) => $.emit(event) },
  view: (h) => {
    const { input } = h.props;
    return h.div.class("space-y-4").children(
      // Films wait to be started: the one that played first would be the one that was looked at first.
      Sides(h, (side) => {
        const { files, show } = h.props[side];
        return [files.length > 0 && Media(h, { files }), show !== null && h.div.class("max-h-[70vh] overflow-y-auto rounded-xl border border-border bg-card p-3 text-sm").children(Value(h, show))];
      }),
      Preference(h, { props: h.props, onEmit: (event) => Message.Decided({ event }) }),
      isFilledIn(input) && Section(h, "Both were asked for").children(Value(h, input)),
    );
  },
});

export const standardComparison = comparePage(StandardComparison);
