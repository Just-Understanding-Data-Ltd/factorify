/** One run under review: the page it is reviewed on, and what becomes of the reviewer's answer. */
import { type ReviewEvent, ReviewEvents, standardPage } from "@factorify/sdk/review";
import { Cause, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ReviewSettingsForm } from "@wb/components/review/review-settings-form";
import { QueryView } from "@wb/components/shell/query-view";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Alert, AlertDescription, AlertTitle } from "@wb/components/ui/alert";
import { Button } from "@wb/components/ui/button";
import { Skeleton } from "@wb/components/ui/skeleton";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { NullableString } from "@wb/domain/field-schemas";
import { Icon } from "@wb/lib/icon";
import { GitBranchIcon, Settings2Icon } from "@wb/lib/icons";
import { choosePage, reviewPages } from "@wb/lib/review-pages";
import { answeredBy, lastLoaded, refresh, ReviewQuery, SubmitReviewCommand } from "@wb/queries";
import { openRun } from "@wb/routes";

const Message = UiSchema.TaggedEnum({
  Answered: { event: ReviewEvents },
  /** The answer is in, and what this page shows has been read again. */
  Sent: { title: Schema.String, next: NullableString },
  NotSent: { why: Schema.String },
  Retried: {},
  OpenedRun: {},
  OpenedSettings: {},
  ClosedSettings: {},
});
const ends = answeredBy((why) => Message.NotSent({ why }));

export const RunReviewEvents = UiSchema.TaggedEnum({
  /** Done with this run, for now or for good. */
  WentOn: { runId: Schema.String },
});

const VERDICTS = { Approved: "good", Rejected: "bad", SentBack: "rewind", Noted: "note" } as const;

/** What the reviewer is told once it is in: of an answer to a review, and of a verdict on a run that has ended. */
const TOLD = {
  Approved: { review: "Approved", ended: "Called good" },
  Rejected: { review: "Rejected", ended: "Called bad" },
  SentBack: { review: "Sent back", ended: "Sent back" },
  Noted: { review: "Saved", ended: "Saved" },
} as const;

const loading = <M>(h: Html.H<M>) =>
  h.div.class("grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]").attr("aria-busy", "true").children(Skeleton(h, { class: "h-96 rounded-xl" }), Skeleton(h, { class: "h-64 rounded-xl" }));

const notice = <M>(h: Html.H<M>, title: string, why: string) => Alert(h).children(AlertTitle(h).children(title), AlertDescription(h).children(why));

export const RunReview = Html.component({
  name: "RunReview",
  props: Schema.Struct({
    runId: Schema.String,
    /** Where it stands among the runs to review, such as "3 of 28". */
    place: Schema.String,
    /** The run to go on to; null when there is no other. */
    next: NullableString,
  }),
  model: Schema.Struct({
    sending: Schema.Boolean,
    /** Counts the answers given here. The page starts afresh after each. */
    round: Schema.Int,
    settingsOpen: Schema.Boolean,
  }),
  message: Message,
  events: RunReviewEvents,
  queries: { subject: { query: ReviewQuery, args: ({ props }) => ({ runId: props.runId }) } },
}).make({
  init: () => ({ sending: false, round: 0, settingsOpen: false }),
  update: {
    Answered: ($, { event }) => {
      const subject = lastLoaded($.queries.subject);
      if (subject === null || $.model.sending) return $.model;
      const { next } = $.props;
      if (event._tag === "Skipped") {
        return next === null ? $.send(ToastProvider, toast.info({ id: "review-next", title: "There is no other run to go on to" })) : $.emit(RunReviewEvents.WentOn({ runId: next }));
      }
      const { _tag, ...said } = event;
      const { review, run, settings } = subject;
      // The list is read again before the answer is reported, and then no longer holds this run: the next one is the next one now.
      const after = settings.autoAdvance && _tag !== "Noted" ? next : null;
      return $.evolve({ sending: true }).run(
        SubmitReviewCommand.make({ runId: run.id, factoryId: run.factoryId, approvalId: review?.approvalId ?? null, verdict: VERDICTS[_tag], ...said }).pipe(
          Command.afterRefetch("5 seconds"),
          ends(() => Message.Sent({ title: TOLD[_tag][review ? "review" : "ended"], next: after })),
        ),
      );
    },
    Sent: ($, { title, next }) => {
      const told = $.send(ToastProvider, toast.success({ id: `review-${$.props.runId}`, title, description: lastLoaded($.queries.subject)?.run.title }));
      return next === null ? told.evolve({ sending: false, round: (round) => round + 1 }) : told.emit(RunReviewEvents.WentOn({ runId: next }));
    },
    NotSent: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-err", title: "Your answer was not saved", description: why })).evolve({ sending: false }),
    Retried: ($) => $.run(refresh("annotate")),
    OpenedRun: ($) => $.run(openRun($.props.runId)),
    OpenedSettings: ($) => $.evolve({ settingsOpen: true }),
    ClosedSettings: ($) => $.evolve({ settingsOpen: false }),
  },
  view: (h, model) => {
    const subject = lastLoaded(h.queries.subject);
    if (subject === null) return QueryView(h, h.queries.subject, { errorTitle: "This run can't be shown", onRetry: Message.Retried(), render: () => loading(h) });

    const { page, problem } = choosePage(reviewPages, subject);
    const { run } = subject;
    const options = {
      key: `${model.round}`,
      props: { ...subject, sending: model.sending },
      onEmit: (event: ReviewEvent) => Message.Answered({ event }),
    };
    const standard = (why: string | null) => h.div.class("space-y-4").children(why !== null && notice(h, "This is the standard review page", why), standardPage.component(h, options));

    return h.div.class("space-y-4").children(
      h.header.class("flex flex-wrap items-center justify-between gap-2").children(
        h.div.class("flex min-w-0 flex-wrap items-center gap-2").children(
          StatusBadge(h, run.status),
          h.h2.class("min-w-0 break-words text-sm font-medium").children(run.title),
          h.span.class("font-mono text-xs text-muted-foreground").children(run.factoryId),
        ),
        h.div.class("flex items-center gap-1.5").children(
          h.span.class("mr-1 text-xs text-muted-foreground").children(h.props.place),
          Button(h, { variant: "outline", size: "xs" }).on("click", Message.OpenedSettings()).children(Icon(h, Settings2Icon), "Page settings"),
          Button(h, { variant: "outline", size: "xs" }).on("click", Message.OpenedRun()).children(Icon(h, GitBranchIcon), "Open the run"),
        ),
      ),
      AsyncResult.isFailure(h.queries.subject) && notice(h, "This may be out of date", "The run could not be read again. What you have filled in is still here."),
      page === null
        ? standard(problem)
        : page.component(h, {
            ...options,
            fallback: (result) =>
              result._tag === "Initial"
                ? loading(h)
                : standard(`${page.file} can't be shown: ${Cause.prettyErrors(result.cause).map(({ message }) => message).join("; ")}. If the workbench was just built again, reload this window.`),
          }),
      model.settingsOpen &&
        ReviewSettingsForm(h, { props: { factoryId: run.factoryId, settings: subject.settings, page: page?.file ?? null }, onEmit: { Closed: () => Message.ClosedSettings() } }),
    );
  },
});
