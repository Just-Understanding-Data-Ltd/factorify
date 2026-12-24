/** Two results side by side: the page they are compared on, and what each turned out to be once the reviewer has answered. */
import { type Comparison, ComparisonSchema } from "@factorify/sdk/protocol";
import { type CompareEvent, CompareEvents, standardComparison } from "@factorify/sdk/review";
import { Cause, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ComparisonResult } from "@wb/features/review/components/comparison-result";
import { loading, notice, onItsPage } from "@wb/features/review/components/its-page";
import { OutOfDate, QueryView } from "@wb/components/shared/query-view";
import { Button } from "@wb/components/ui/button";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { choosePage, reviewPages } from "@wb/features/review/review-pages";
import { AnswerComparisonCommand, ComparisonQuery } from "@wb/features/review/queries";
import { Busy } from "@wb/lib/field-schemas";
import type { WorkbenchApiError } from "@wb/lib/errors";
import { focusOn } from "@wb/lib/focus";
import { refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded, whyNotLoaded } from "@wb/lib/results";

const Message = UiSchema.TaggedEnum({
  /** The two have been read, for the first time or again. */
  Loaded: {},
  Answered: { event: CompareEvents },
  /** The answer is in, and the comparison has been read again: it now says which is which. */
  Sent: {},
  NotSent: { why: Schema.String },
  Retried: {},
  WantedNew: {},
  Finished: {},
});
const ends = answeredBy((why) => Message.NotSent({ why }));

export const RunComparisonEvents = UiSchema.TaggedEnum({
  /** Done with these two, for now or for good. */
  WentOn: {},
  /** Asks for the two as they are now, as one of them was made again. */
  WantedNew: {},
});

/** Whether one of the two has gone on since they were put side by side, which is all that reading a comparison is refused for. */
const hasGoneOn = <A>(result: AsyncResult.AsyncResult<A, WorkbenchApiError>): boolean =>
  AsyncResult.isFailure(result) && Option.exists(Cause.findErrorOption(result.cause), ({ status }) => status === 409);

const LOOK_FIRST = toast.info({ id: "review-err", title: "Look at the new version first", description: "One of these two was made again since you opened them, so your answer was not saved." });

/** Where the focus goes once the two are answered, as the button that did it is gone. */
const Results = Html.ref("RunComparison.results", "div");

export const RunComparison = Html.component({
  name: "RunComparison",
  props: Schema.Struct({
    comparisonId: Schema.String,
    /** Whoever shows this knows which two they are, and can put them side by side again. */
    canOpenAnew: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    sending: Busy,
    /** The two as they are on the page, which stay there while they are opened anew: what was written of them is in it. */
    shown: Schema.NullOr(Schema.toType(ComparisonSchema)),
  }),
  message: Message,
  events: RunComparisonEvents,
  queries: { comparison: { query: ComparisonQuery, args: ({ props }) => ({ comparisonId: props.comparisonId }), onChange: (result) => (result._tag === "Success" && !result.waiting ? Message.Loaded() : undefined) } },
}).make({
  init: () => ({ sending: false, shown: null }),
  update: {
    Loaded: ($) => $.evolve({ shown: lastLoaded($.queries.comparison) }),
    Answered: ($, { event }) => {
      if ($.model.sending) return $.model;
      if (event._tag === "Skipped") return $.emit(RunComparisonEvents.WentOn());
      if (hasGoneOn($.queries.comparison) || $.model.shown?.id !== $.props.comparisonId) return $.send(ToastProvider, LOOK_FIRST);
      const { _tag, ...said } = event;
      return $.evolve({ sending: true }).run(
        AnswerComparisonCommand.make({ comparisonId: $.props.comparisonId, ...said }).pipe(Command.afterRefetch("5 seconds"), ends(() => Message.Sent())),
      );
    },
    Sent: ($) => $.evolve({ sending: false }).run(focusOn(Results)),
    NotSent: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-err", title: "Your answer was not saved", description: why })).evolve({ sending: false }),
    Retried: ($) => $.run(refresh("annotate")),
    WantedNew: ($) => $.emit(RunComparisonEvents.WantedNew()),
    Finished: ($) => $.emit(RunComparisonEvents.WentOn()),
  },
  view: (h, { sending, shown }) => {
    const { comparison } = h.queries;
    const why = whyNotLoaded(comparison);
    const isOld = hasGoneOn(comparison) || (shown !== null && shown.id !== h.props.comparisonId);
    const page = ({ outcome, ...compared }: Comparison) => {
      const { factoryId, settings } = compared;
      if (outcome !== null) return ComparisonResult(h, { props: { factoryId, autoAdvance: settings.autoAdvance, outcome }, onEmit: { Done: () => Message.Finished() } });

      const options = { props: { ...compared, sending }, onEmit: (event: CompareEvent) => Message.Answered({ event }) };
      return onItsPage(h, choosePage(reviewPages, compared), {
        own: (own, fallback) => own.comparison(h, { ...options, fallback }),
        standard: () => standardComparison.component(h, options),
      });
    };
    return h.div.class("space-y-4").children(
      isOld &&
        notice(
          h,
          "One of these two was made again since you opened them",
          "They can only be judged as they are now. What you have written is kept, and A and B stay on their sides.",
          h.props.canOpenAnew ? Button(h, { variant: "outline", size: "xs" }).on("click", Message.WantedNew()).children("Show the new version") : "Open them again from the list of runs to review.",
        ),
      shown === null
        ? QueryView(h, comparison, { errorTitle: "This comparison can't be shown", onRetry: Message.Retried(), render: () => loading(h) })
        : why !== null && !hasGoneOn(comparison) && OutOfDate(h, { why, onRetry: Message.Retried() }),
      shown !== null && h.div.key("comparison").ref(Results).attrs({ role: "group", "aria-label": "The two results", tabindex: "-1" }).class("outline-none").children(page(shown)),
    );
  },
});
