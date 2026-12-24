/** Two results side by side: the page they are compared on, and what each turned out to be once the reviewer has answered. */
import { type CompareEvent, CompareEvents, standardComparison } from "@factorify/sdk/review";
import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ComparisonResult } from "@wb/features/review/components/comparison-result";
import { loading, onItsPage } from "@wb/features/review/components/its-page";
import { QueryView } from "@wb/components/shared/query-view";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { choosePage, reviewPages } from "@wb/features/review/review-pages";
import { AnswerComparisonCommand, ComparisonQuery } from "@wb/features/review/queries";
import { Busy } from "@wb/lib/field-schemas";
import { refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";

const Message = UiSchema.TaggedEnum({
  Answered: { event: CompareEvents },
  /** The answer is in, and the comparison has been read again: it now says which is which. */
  Sent: {},
  NotSent: { why: Schema.String },
  Retried: {},
  Finished: {},
});
const ends = answeredBy((why) => Message.NotSent({ why }));

export const RunComparisonEvents = UiSchema.TaggedEnum({
  /** Done with these two, for now or for good. */
  WentOn: {},
});

export const RunComparison = Html.component({
  name: "RunComparison",
  props: Schema.Struct({ comparisonId: Schema.String }),
  model: Schema.Struct({ sending: Busy }),
  message: Message,
  events: RunComparisonEvents,
  queries: { comparison: { query: ComparisonQuery, args: ({ props }) => ({ comparisonId: props.comparisonId }) } },
}).make({
  init: () => ({ sending: false }),
  update: {
    Answered: ($, { event }) => {
      if ($.model.sending) return $.model;
      if (event._tag === "Skipped") return $.emit(RunComparisonEvents.WentOn());
      const { _tag, ...said } = event;
      return $.evolve({ sending: true }).run(
        AnswerComparisonCommand.make({ comparisonId: $.props.comparisonId, ...said }).pipe(Command.afterRefetch("5 seconds"), ends(() => Message.Sent())),
      );
    },
    Sent: ($) => $.evolve({ sending: false }),
    NotSent: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-err", title: "Your answer was not saved", description: why })).evolve({ sending: false }),
    Retried: ($) => $.run(refresh("annotate")),
    Finished: ($) => $.emit(RunComparisonEvents.WentOn()),
  },
  view: (h, model) => {
    const comparison = lastLoaded(h.queries.comparison);
    if (comparison === null) return QueryView(h, h.queries.comparison, { errorTitle: "This comparison can't be shown", onRetry: Message.Retried(), render: () => loading(h) });
    const { outcome, ...compared } = comparison;
    const { factoryId, settings } = compared;
    if (outcome !== null) return ComparisonResult(h, { props: { factoryId, autoAdvance: settings.autoAdvance, outcome }, onEmit: { Done: () => Message.Finished() } });

    const options = { props: { ...compared, sending: model.sending }, onEmit: (event: CompareEvent) => Message.Answered({ event }) };
    return onItsPage(h, choosePage(reviewPages, compared), {
      own: (page, fallback) => page.comparison(h, { ...options, fallback }),
      standard: () => standardComparison.component(h, options),
    });
  },
});
