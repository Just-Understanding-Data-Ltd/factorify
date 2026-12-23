/**
 * The page the example's articles are reviewed on: the draft next to its facts, a score for clarity, and faults to
 * tick. The workbench uses it because it is named after the factory. Without it, the factory would have the
 * standard page. At the end is the page two articles are compared on.
 */
import {
  CompareEvents, comparePage, CompareProps, Decision, Earlier, Preference, reviewPage, ReviewEvents, ReviewProps, savedFields, Score, Section, Sides, SideSchema, stepValue, Ticks, toggled, Value,
} from "@factorify/sdk/review";
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Facts } from "../facts";

const FAULTS = ["wrong fact", "flat opening", "too long", "filler"];

/** The page's own fields. They are kept with the verdict, and the writer is given them when the draft is sent back. */
const Fields = Schema.Struct({ clarity: Schema.NullOr(Schema.Number), faults: Schema.Array(Schema.String) });

const Message = UiSchema.TaggedEnum({
  PickedClarity: { score: Schema.NullOr(Schema.Number) },
  ToggledFault: { fault: Schema.String },
  Decided: { event: ReviewEvents },
});

export const ArticleReview = Html.component({ name: "ArticleReview", props: ReviewProps, model: Fields, message: Message, events: ReviewEvents }).make({
  init: ($) => savedFields($.props, Fields) ?? { clarity: null, faults: [] },
  update: {
    PickedClarity: ($, { score }) => $.evolve({ clarity: score }),
    ToggledFault: ($, { fault }) => $.evolve({ faults: (faults) => toggled(faults, fault) }),
    Decided: ($, { event }) => $.emit(event),
  },
  view: (h, fields) =>
    h.div.class("grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]").children(
      Section(h, "The draft").children(h.div.class("max-w-prose text-base leading-relaxed").children(Value(h, h.props.show))),
      h.div.class("space-y-4").children(
        Section(h, "Is it clear, and is it right?").children(
          Score(h, { label: "Clarity", of: 5, score: fields.clarity, onPick: (score) => Message.PickedClarity({ score }) }),
          Ticks(h, { label: "Faults", of: FAULTS, ticked: fields.faults, onToggle: (fault) => Message.ToggledFault({ fault }) }),
        ),
        Decision(h, { props: { ...h.props, data: fields }, onEmit: (event) => Message.Decided({ event }) }),
        Section(h, "The facts it was given").children(Value(h, stepValue(h.props, "research", Facts)?.facts ?? [])),
        Earlier(h, h.props.annotations),
      ),
    ),
});

export default reviewPage(ArticleReview);

const Clarity = Schema.NullOr(Schema.Number);
const CompareMessage = UiSchema.TaggedEnum({ PickedClarity: { side: SideSchema, score: Clarity }, Decided: { event: CompareEvents } });

/** Two articles side by side, each with its own score for clarity. Nothing here says which is which: that comes after the answer. */
export const ArticleComparison = Html.component({ name: "ArticleComparison", props: CompareProps, model: Schema.Struct({ a: Clarity, b: Clarity }), message: CompareMessage, events: CompareEvents }).make({
  init: () => ({ a: null, b: null }),
  update: {
    PickedClarity: ($, { side, score }) => $.evolve(side === "a" ? { a: score } : { b: score }),
    Decided: ($, { event }) => $.emit(event),
  },
  view: (h, clarity) =>
    h.div.class("space-y-4").children(
      Sides(h, (side) => [
        h.div.class("max-w-prose text-base leading-relaxed").children(Value(h, h.props[side].show)),
        Score(h, { label: "Clarity", of: 5, score: clarity[side], onPick: (score) => CompareMessage.PickedClarity({ side, score }) }),
      ]),
      Preference(h, { props: { ...h.props, data: { a: { clarity: clarity.a }, b: { clarity: clarity.b } } }, onEmit: (event) => CompareMessage.Decided({ event }) }),
    ),
});

export const compare = comparePage(ArticleComparison);
