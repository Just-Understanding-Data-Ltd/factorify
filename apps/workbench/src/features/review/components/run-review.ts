/** One run under review: the page it is reviewed on, or the one it is compared with another on, and what becomes of the reviewer's answer. */
import type { ReviewSubject } from "@factorify/sdk/protocol";
import { type ReviewEvent, ReviewEvents, standardPage } from "@factorify/sdk/review";
import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { CompareWith } from "@wb/features/review/components/compare-with";
import { loading, notice, onItsPage } from "@wb/features/review/components/its-page";
import { ReviewSettingsForm } from "@wb/features/review/components/review-settings-form";
import { RunComparison } from "@wb/features/review/components/run-comparison";
import { QueryView } from "@wb/components/shared/query-view";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Button } from "@wb/components/ui/button";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { NullableString, optStr } from "@wb/lib/field-schemas";
import { Icon } from "@wb/lib/icon";
import { GitBranchIcon, Settings2Icon } from "@wb/lib/icons";
import { choosePage, reviewPages } from "@wb/features/review/review-pages";
import { OpenComparisonCommand, ReviewQuery, SubmitReviewCommand } from "@wb/features/review/queries";
import { refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import { openRun } from "@wb/lib/routes";
import { filled } from "@wb/lib/table-url-state";

const Message = UiSchema.TaggedEnum({
  /** The run has been read, for the first time or again. */
  Loaded: {},
  /** It stands next to another now. */
  Paired: { comparisonId: Schema.String },
  NotPaired: { why: Schema.String },
  /** Leaves the comparison, to see this run by itself. */
  WantedAlone: {},
  /** Done with the comparison. */
  Compared: {},
  Answered: { event: ReviewEvents },
  /** The answer is in, and what this page shows has been read again. A note decides nothing. */
  Sent: { title: Schema.String, next: NullableString, decided: Schema.Boolean },
  NotSent: { why: Schema.String },
  Retried: {},
  OpenedRun: {},
  Opened: { form: Schema.Literals(["settings", "compare"]) },
  Closed: {},
});
const ends = answeredBy((why) => Message.NotSent({ why }));

export const RunReviewEvents = UiSchema.TaggedEnum({
  /** Done with this run, for now or for good. */
  WentOn: { runId: Schema.String },
});

const NO_OTHER = toast.info({ id: "review-next", title: "There is no other run to go on to" });

const VERDICTS = { Approved: "good", Rejected: "bad", SentBack: "rewind", Noted: "note" } as const;

/** What the reviewer is told once their answer is in. */
const TOLD = { Approved: "Approved", Rejected: "Rejected", SentBack: "Sent back", Noted: "Saved" } as const;

/** The run to show next to this one, when its factory's page shows two at once. */
const partnerOf = ({ compareWith, settings }: ReviewSubject): string | null => (settings.mode === "blind-comparison" ? compareWith : null);

export const RunReview = Html.component({
  name: "RunReview",
  props: Schema.Struct({
    runId: Schema.String,
    /** The review that the reviewer came for, by its name. Without it, the one that has waited longest. */
    entry: optStr,
    /** Where it stands among the runs to review, such as "3 of 28". */
    place: Schema.String,
    /** The runs to go on to, the next one first. */
    others: Schema.Array(Schema.String),
  }),
  model: Schema.Struct({
    sending: Schema.Boolean,
    /** Counts the answers given here. The page starts afresh after each. */
    round: Schema.Int,
    form: Schema.NullOr(Schema.Literals(["settings", "compare"])),
    /** Whether it is compared with another, when its page does that: `alone` once the reviewer wants to see it by itself. */
    pair: Schema.Union([Schema.Literals(["none", "asked", "alone"]), Schema.Struct({ comparisonId: Schema.String })]),
  }),
  message: Message,
  events: RunReviewEvents,
  queries: {
    subject: { query: ReviewQuery, args: ({ props: { runId, entry } }) => ({ runId, ...filled({ entry }) }), onChange: (result) => (result._tag === "Success" && !result.waiting ? Message.Loaded() : undefined) },
  },
}).make({
  // Who came for one review of a run has seen whose it is, and is shown that one.
  init: ({ props }) => ({ sending: false, round: 0, form: null, pair: props.entry === undefined ? "none" : "alone" }),
  update: {
    Loaded: ($) => {
      const subject = lastLoaded($.queries.subject);
      const partner = subject && partnerOf(subject);
      if (partner === null || $.model.pair !== "none") return $.model;
      return $.evolve({ pair: "asked" }).run(
        OpenComparisonCommand.make({ runId: $.props.runId, withRunId: partner }).pipe(answeredBy((why) => Message.NotPaired({ why }))(({ comparisonId }) => Message.Paired({ comparisonId }))),
      );
    },
    Paired: ($, { comparisonId }) => $.evolve({ pair: { comparisonId } }),
    NotPaired: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-err", title: "It can't be compared, so it is shown by itself", description: why })).evolve({ pair: "alone" }),
    WantedAlone: ($) => $.evolve({ pair: "alone" }),
    Compared: ($) => {
      const subject = lastLoaded($.queries.subject);
      // The other of the two would only bring the reviewer back to the same comparison.
      const next = $.props.others.find((runId) => runId !== subject?.compareWith);
      return next === undefined ? $.send(ToastProvider, NO_OTHER) : $.emit(RunReviewEvents.WentOn({ runId: next }));
    },
    Answered: ($, { event }) => {
      const subject = lastLoaded($.queries.subject);
      if (subject === null || $.model.sending) return $.model;
      const { entry, others: [next = null] } = $.props;
      if (event._tag === "Skipped") {
        if (next !== null) return $.emit(RunReviewEvents.WentOn({ runId: next }));
        return entry === undefined ? $.send(ToastProvider, NO_OTHER) : $.run(openRun($.props.runId));
      }
      const { _tag, ...said } = event;
      const { review, run, settings } = subject;
      // The list is read again before the answer is reported, and then no longer holds this run: the next one is the next one now.
      const decided = _tag !== "Noted";
      const after = settings.autoAdvance && decided ? next : null;
      return $.evolve({ sending: true }).run(
        SubmitReviewCommand.make({ runId: run.id, factoryId: run.factoryId, approvalId: review?.approvalId ?? null, verdict: VERDICTS[_tag], ...said }).pipe(
          Command.afterRefetch("5 seconds"),
          ends(() => Message.Sent({ title: TOLD[_tag], next: after, decided })),
        ),
      );
    },
    Sent: ($, { title, next, decided }) => {
      const { runId, entry } = $.props;
      const told = $.send(ToastProvider, toast.success({ id: `review-${runId}`, title, description: lastLoaded($.queries.subject)?.run.title }));
      if (next !== null) return told.emit(RunReviewEvents.WentOn({ runId: next }));
      // Who came for one review came from its run, and there is nothing left to do here.
      if (decided && entry !== undefined) return told.run(openRun(runId));
      return told.evolve({ sending: false, round: (round) => round + 1 });
    },
    NotSent: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-err", title: "Your answer was not saved", description: why })).evolve({ sending: false }),
    Retried: ($) => $.run(refresh("annotate")),
    OpenedRun: ($) => $.run(openRun($.props.runId)),
    Opened: ($, { form }) => $.evolve({ form }),
    Closed: ($) => $.evolve({ form: null }),
  },
  view: (h, model) => {
    const subject = lastLoaded(h.queries.subject);
    if (subject === null) return QueryView(h, h.queries.subject, { errorTitle: "This run can't be shown", onRetry: Message.Retried(), render: () => loading(h) });

    const { run, settings, stillMaking } = subject;
    const chosen = choosePage(reviewPages, { page: subject.page, factoryId: run.factoryId });
    const { pair } = model;
    // Nothing of this run by itself is shown while it is compared: that would give away which of the two it is.
    const compared = settings.mode === "blind-comparison" && pair !== "alone" && (pair !== "none" || partnerOf(subject) !== null);
    const page = () => {
      const options = { key: `${model.round}`, props: { ...subject, sending: model.sending }, onEmit: (event: ReviewEvent) => Message.Answered({ event }) };
      return onItsPage(h, chosen, { own: ({ component }, fallback) => component(h, { ...options, fallback }), standard: () => standardPage.component(h, options) });
    };

    return h.div.class("space-y-4").children(
      h.header.class("flex flex-wrap items-center justify-between gap-2").children(
        h.div.class("flex min-w-0 flex-wrap items-center gap-2").children(
          !compared && StatusBadge(h, run.status),
          h.h2.class("min-w-0 break-words text-sm font-medium").children(run.title),
          h.span.class("font-mono text-xs text-muted-foreground").children(run.factoryId),
          h.props.entry !== undefined && h.span.class("text-xs text-muted-foreground").children("Review ", h.span.class("font-mono").children(h.props.entry)),
        ),
        h.div.class("flex flex-wrap items-center gap-1.5").children(
          h.span.class("mr-1 whitespace-nowrap text-xs text-muted-foreground").children(h.props.place),
          Button(h, { variant: "outline", size: "xs" }).on("click", Message.Opened({ form: "settings" })).children(Icon(h, Settings2Icon), "Page settings"),
          ...(compared
            ? [Button(h, { variant: "outline", size: "xs" }).on("click", Message.WantedAlone()).children("Show one at a time")]
            : [
                Button(h, { variant: "outline", size: "xs" }).on("click", Message.Opened({ form: "compare" })).children("Compare with..."),
                Button(h, { variant: "outline", size: "xs" }).on("click", Message.OpenedRun()).children(Icon(h, GitBranchIcon), "Open the run"),
              ]),
        ),
      ),
      AsyncResult.isFailure(h.queries.subject) && notice(h, "This may be out of date", "The run could not be read again. What you have filled in is still here."),
      h.props.entry !== undefined && subject.review === null && !model.sending &&
        notice(h, "This review no longer waits", "It has been answered, or the run has moved on and asks for it again if it still needs it. The run as it is now is below."),
      settings.mode === "blind-comparison" && !compared && stillMaking > 0 &&
        notice(h, `${stillMaking} more of this title ${stillMaking === 1 ? "is" : "are"} still being made`, "Skip this one to compare it when the other is there, or judge it by itself now."),
      !compared ? page() : typeof pair === "string" ? loading(h) : RunComparison(h, { key: pair.comparisonId, props: pair, onEmit: { WentOn: () => Message.Compared() } }),
      model.form === "settings" && ReviewSettingsForm(h, { props: { factoryId: run.factoryId, settings, page: chosen.page?.file ?? null }, onEmit: { Closed: () => Message.Closed() } }),
      model.form === "compare" && CompareWith(h, { props: { runId: run.id, factoryId: run.factoryId, title: run.title }, onEmit: { Closed: () => Message.Closed() } }),
    );
  },
});
