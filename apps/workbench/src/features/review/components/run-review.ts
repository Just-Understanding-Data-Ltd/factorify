/** One run under review: the page it is reviewed on, or the one it is compared with another on, and what becomes of the reviewer's answer. */
import { ReviewAttachmentSchema, type ReviewSubject, ReviewSubjectSchema, type ReviewSurface } from "@factorify/sdk/protocol";
import { type ReviewEvent, ReviewEvents, standardPage } from "@factorify/sdk/review";
import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { CompareWith } from "@wb/features/review/components/compare-with";
import { loading, notice, onItsPage } from "@wb/features/review/components/its-page";
import { ReviewSettingsForm } from "@wb/features/review/components/review-settings-form";
import { RunComparison } from "@wb/features/review/components/run-comparison";
import { WorkspaceBadge } from "@wb/components/shared/factory-filter";
import { OutOfDate, QueryView } from "@wb/components/shared/query-view";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Button } from "@wb/components/ui/button";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { Busy, NullableString, optStr, untilAnswered } from "@wb/lib/field-schemas";
import { focusOn } from "@wb/lib/focus";
import { Icon } from "@wb/lib/icon";
import { GitBranchIcon, Settings2Icon } from "@wb/lib/icons";
import { type ChosenPage, choosePage, reviewPages } from "@wb/features/review/review-pages";
import { OpenComparisonCommand, ReviewQuery, SubmitReviewCommand, SurfaceFileQuery } from "@wb/features/review/queries";
import { UploadAttachmentsCommand } from "@wb/features/runs/queries";
import { refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded, whyNotLoaded } from "@wb/lib/results";
import { openRun } from "@wb/lib/routes";
import { VERDICT_WORDS } from "@wb/lib/run-status";
import { filled } from "@wb/lib/table-url-state";
import { sentence } from "@wb/lib/utils";

const Message = UiSchema.TaggedEnum({
  /** The run has been read, for the first time or again. */
  Loaded: {},
  /** It stands next to another now. */
  Paired: { comparisonId: Schema.String, withRunId: Schema.String },
  NotPaired: { why: Schema.String },
  /** Asks for the two as they are now, one of which was made again. */
  WantedNewPair: {},
  NotPairedAgain: { why: Schema.String },
  /** Leaves the comparison, to see this run by itself. */
  WantedAlone: {},
  /** Done with the comparison. */
  Compared: {},
  Answered: { event: ReviewEvents },
  /** The files have reached the run, and go with the answer that is being written. */
  Attached: { attachments: Schema.Array(ReviewAttachmentSchema) },
  NotAttached: { why: Schema.String },
  /** The answer is in, and what this page shows has been read again. A note decides nothing. */
  Sent: { title: Schema.String, next: NullableString, decided: Schema.Boolean },
  NotSent: { why: Schema.String },
  Retried: {},
  /** Asks for the run as it is now, in place of what it was when they opened it. */
  WantedNew: {},
  /** Goes on past a run that could not be read. */
  PassedBy: { runId: Schema.String },
  OpenedRun: {},
  Opened: { form: Schema.Literals(["settings", "compare"]) },
  Closed: {},
});
const ends = answeredBy((why) => Message.NotSent({ why }));

/** Puts a run next to another, or finds where the two are already. */
const openPair = (runId: string, withRunId: string, failed: (why: string) => typeof Message.Type) =>
  OpenComparisonCommand.make({ runId, withRunId }).pipe(answeredBy(failed)(({ comparisonId }) => Message.Paired({ comparisonId, withRunId })));

export const RunReviewEvents = UiSchema.TaggedEnum({
  /** Done with this run, for now or for good. */
  WentOn: { runId: Schema.String },
});

const NO_OTHER = toast.info({ id: "review-next", title: "There is no other run to go on to" });

const LOOK_FIRST = toast.info({ id: "review-err", title: "Look at the new version first", description: "This run has gone on since you opened it, so nothing was decided." });

/** What there is to judge. A file is named after what is in it. */
const workOf = ({ files, main, page, run, show, steps, surface }: ReviewSubject): string => JSON.stringify([run.input, page, show, surface, steps, files, main]);

/** The file that a review's own surface is, among the run's. Undefined when the surface is written out, or the run has no such file. */
const surfaceFileOf = ({ files, surface }: ReviewSubject) =>
  surface !== null && "file" in surface ? files.find(({ name }) => surface.file === name || surface.file.endsWith(`/${name}`)) : undefined;

/** A review that brings a surface of its own is on the standard page, unless its workflow names another. */
const STANDARD: ChosenPage = { page: null, problem: null };

/** Whether the run is no longer what the reviewer opened: its review is over, and there is something else to judge or another review waits. One that had ended is made again. */
const hasGoneOn = (shown: ReviewSubject | null, subject: ReviewSubject): boolean => {
  if (shown === null) return false;
  const [opened, waits] = [shown.review, subject.review];
  if (opened === null) return shown.run.ended && (!subject.run.ended || workOf(shown) !== workOf(subject));
  return opened.approvalId !== waits?.approvalId && (workOf(shown) !== workOf(subject) || (waits !== null && waits.name !== opened.name));
};

/** What is on the page once the run has been read again. It keeps the review that it was opened for, also when that has been answered. */
const readAgain = (shown: ReviewSubject | null, subject: ReviewSubject | null): ReviewSubject | null =>
  subject === null || hasGoneOn(shown, subject) ? shown : { ...subject, review: subject.review ?? shown?.review ?? null };

/** Where the focus goes once the button that was pressed is gone. */
const Title = Html.ref("RunReview.title", "h2");

const VERDICTS = { Approved: "good", Rejected: "bad", SentBack: "rewind", Noted: "note" } as const;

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
    /** The run as it was when the answer was given that is on its way; null when none is. News of that answer comes before it is reported, and the page stays as it was until then. */
    sending: untilAnswered(Schema.NullOr(Schema.toType(ReviewSubjectSchema)), null),
    /** Counts the answers given here. The page starts afresh after each. */
    round: Schema.Int,
    /** The run as the reviewer opened it, which is what they have filled in is about. What it has become since waits until they ask for it. */
    shown: Schema.NullOr(Schema.toType(ReviewSubjectSchema)),
    form: Schema.NullOr(Schema.Literals(["settings", "compare"])),
    /** Whether it is compared with another, when its page does that: `alone` once the reviewer wants to see it by itself, `early` when they began on it before there was another, or before its page did that. */
    pair: Schema.Union([Schema.Literals(["none", "asked", "alone", "early"]), Schema.Struct({ comparisonId: Schema.String, withRunId: Schema.String })]),
    /** The pictures and films that go with the answer the reviewer is writing. */
    attachments: Schema.Array(ReviewAttachmentSchema),
    /** Files are on their way to the run. */
    attaching: Busy,
  }),
  message: Message,
  events: RunReviewEvents,
  queries: {
    subject: { query: ReviewQuery, args: ({ props: { runId, entry } }) => ({ runId, ...filled({ entry }) }), onChange: (result) => (result._tag === "Success" && !result.waiting ? Message.Loaded() : undefined) },
    /** The HTML of the review's own surface, when that is a file of the run. */
    surface: {
      query: SurfaceFileQuery,
      args: ({ model, queries }) => {
        const subject = model.shown ?? lastLoaded(queries.subject);
        const file = subject === null ? undefined : surfaceFileOf(subject);
        return file === undefined ? undefined : { url: file.url };
      },
      // Another run's surface is not the one to judge this run on.
      dropPrevious: true,
    },
  },
  // Whoever goes back never hears that the two were brought together. They see this one by itself, and how to compare it.
  restore: (model) => (model.pair === "asked" ? { ...model, pair: "early" as const } : model),
}).make({
  // Who came for one review of a run has seen whose it is, and is shown that one.
  init: ({ props }) => ({ sending: null, round: 0, shown: null, form: null, pair: props.entry === undefined ? "none" : "alone", attachments: [], attaching: false }),
  update: {
    Loaded: ($) => {
      const subject = lastLoaded($.queries.subject);
      if (subject === null || $.model.sending !== null) return $.model;
      const { pair, shown } = $.model;
      const now = $.evolve({ shown: readAgain(shown, subject) });
      if (subject.settings.mode !== "blind-comparison" || pair !== "none") return now;
      const withRunId = subject.compareWith;
      // One that arrives later does not take the page from under the reviewer's hands, nor does a factory that has two compared from now on.
      if (withRunId === null || shown !== null) return now.evolve({ pair: "early" });
      return now.evolve({ pair: "asked" }).run(openPair($.props.runId, withRunId, (why) => Message.NotPaired({ why })));
    },
    Paired: ($, pair) => $.evolve({ pair: { comparisonId: pair.comparisonId, withRunId: pair.withRunId } }),
    NotPaired: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-err", title: "It can't be compared, so it is shown by itself", description: why })).evolve({ shown: lastLoaded($.queries.subject), pair: "alone" }),
    WantedNewPair: ($) => {
      const { pair } = $.model;
      if (typeof pair === "string") return $.model;
      return $.run(openPair($.props.runId, pair.withRunId, (why) => Message.NotPairedAgain({ why })), focusOn(Title));
    },
    NotPairedAgain: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-err", title: "The new version can't be compared yet", description: why })),
    WantedAlone: ($) => $.evolve({ shown: lastLoaded($.queries.subject), pair: "alone" }).run(focusOn(Title)),
    Compared: ($) => {
      const { pair } = $.model;
      const partner = typeof pair === "string" ? null : pair.withRunId;
      const { others } = $.props;
      // The other of the two was just looked at. Until they are answered, it would only bring the reviewer back to the same comparison.
      const unanswered = lastLoaded($.queries.subject)?.compareWith === partner;
      const next = others.find((runId) => runId !== partner) ?? (unanswered ? undefined : others[0]);
      return next === undefined ? $.send(ToastProvider, NO_OTHER) : $.emit(RunReviewEvents.WentOn({ runId: next }));
    },
    Answered: ($, { event }) => {
      const subject = lastLoaded($.queries.subject);
      if (subject === null || $.model.sending !== null) return $.model;
      const { entry, others: [next = null] } = $.props;
      if (event._tag === "Skipped") {
        if (next !== null) return $.emit(RunReviewEvents.WentOn({ runId: next }));
        return entry === undefined ? $.send(ToastProvider, NO_OTHER) : $.run(openRun($.props.runId));
      }
      if (event._tag === "Attached") {
        if ($.model.attaching) return $.model;
        const attached = answeredBy((why) => Message.NotAttached({ why }));
        return $.evolve({ attaching: true }).run(
          UploadAttachmentsCommand.make({ runId: subject.run.id, files: event.files }).pipe(
            attached((uploaded) =>
              Message.Attached({ attachments: uploaded.map(({ artifactId, filename, mediaUrl, mimeType, bytes, sha256 }) => ({ artifactId, name: filename, url: mediaUrl, mimeType, bytes, sha256 })) }),
            ),
          ),
        );
      }
      if (event._tag === "Detached") return $.evolve({ attachments: (attached) => attached.filter(({ artifactId }) => artifactId !== event.artifactId) });
      // What is still on its way would not go with the answer.
      if ($.model.attaching) return $.model;
      const { _tag, ...said } = event;
      const verdict = VERDICTS[_tag];
      const { review, run, settings } = subject;
      if (verdict !== "note" && hasGoneOn($.model.shown, subject)) return $.send(ToastProvider, LOOK_FIRST);
      // The list is read again before the answer is reported, and then no longer holds this run: the next one is the next one now.
      const decided = verdict !== "note";
      const after = settings.autoAdvance && decided ? next : null;
      return $.evolve({ sending: subject }).run(
        SubmitReviewCommand.make({ runId: run.id, factoryId: run.factoryId, approvalId: review?.approvalId ?? null, verdict, ...said }).pipe(
          Command.afterRefetch("5 seconds"),
          ends(() => Message.Sent({ title: decided ? sentence(VERDICT_WORDS[verdict]) : "Saved", next: after, decided })),
        ),
      );
    },
    Attached: ($, { attachments }) => $.evolve({ attaching: false, attachments: (attached) => [...attached, ...attachments] }),
    NotAttached: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-err", title: "The files were not attached", description: why })).evolve({ attaching: false }),
    Sent: ($, { title, next, decided }) => {
      const { runId, entry } = $.props;
      const subject = lastLoaded($.queries.subject);
      const told = $.send(ToastProvider, toast.success({ id: `review-${runId}`, title, description: subject?.run.title }));
      if (next !== null) return told.emit(RunReviewEvents.WentOn({ runId: next }));
      // Who came for one review came from its run, and there is nothing left to do here.
      if (decided && entry !== undefined) return told.run(openRun(runId));
      // What was attached went with the answer, and the next one begins with nothing.
      const now = told.evolve({ sending: null, round: (round) => round + 1, attachments: [], shown: decided ? subject : readAgain($.model.shown, subject) });
      return decided ? now.run(focusOn(Title)) : now;
    },
    NotSent: ($, { why }) =>
      $.send(ToastProvider, toast.error({ id: "review-err", title: "Your answer was not saved", description: why })).evolve({ sending: null, shown: readAgain($.model.shown, lastLoaded($.queries.subject)) }),
    Retried: ($) => $.run(refresh("annotate")),
    WantedNew: ($) => $.evolve({ shown: lastLoaded($.queries.subject) }).run(focusOn(Title)),
    PassedBy: ($, { runId }) => $.emit(RunReviewEvents.WentOn({ runId })),
    OpenedRun: ($) => $.run(openRun($.props.runId)),
    Opened: ($, { form }) => $.evolve({ form }),
    Closed: ($) => $.evolve({ form: null }),
  },
  view: (h, model) => {
    const subject = model.sending ?? lastLoaded(h.queries.subject);
    const why = whyNotLoaded(h.queries.subject);
    if (subject === null) {
      const [next] = h.props.others;
      return h.div.class("space-y-3").children(
        QueryView(h, h.queries.subject, { errorTitle: "This run can't be shown", onRetry: Message.Retried(), render: () => loading(h) }),
        why !== null && next !== undefined && Button(h, { variant: "outline", size: "sm" }).on("click", Message.PassedBy({ runId: next })).children("Go on to the next run"),
      );
    }

    const { annotations, compareWith, review, run, settings, stillMaking } = subject;
    const shown = model.shown ?? subject;
    const chosen = shown.surface !== null && shown.page === null ? STANDARD : choosePage(reviewPages, { page: shown.page, factoryId: run.factoryId });
    /** The surface as a page can draw it: a file's HTML once it is read. None, and why, for one that can't be read. */
    const drawn = (): { readonly surface: ReviewSurface | null; readonly problem: string | null } => {
      const { surface } = shown;
      if (surface === null || "html" in surface) return { surface, problem: null };
      const file = surfaceFileOf(shown);
      if (file === undefined) return { surface: null, problem: `The run has published no file called ${surface.file}` };
      const html = lastLoaded(h.queries.surface);
      if (html !== null) return { surface: { html }, problem: null };
      const unread = whyNotLoaded(h.queries.surface);
      return unread === null ? { surface, problem: null } : { surface: null, problem: `${file.name} could not be read: ${unread.replace(/\.$/, "")}` };
    };
    const { surface, problem: noSurface } = drawn();
    const { pair } = model;
    // Nothing of this run by itself is shown while it is compared: that would give away which of the two it is.
    const compared = typeof pair !== "string" || pair === "asked" || (pair === "none" && model.shown === null && settings.mode === "blind-comparison" && compareWith !== null);
    const now = { annotations, run, settings, review: review === null ? null : (shown.review ?? review), sending: model.sending !== null, attachments: model.attachments, attaching: model.attaching };
    const page = () => {
      const options = { key: `${model.round}`, props: { ...shown, ...now, surface }, onEmit: (event: ReviewEvent) => Message.Answered({ event }) };
      return onItsPage(h, chosen, { own: ({ component }, fallback) => component(h, { ...options, fallback }), standard: () => standardPage.component(h, options) });
    };

    /** That the review on the page is no longer the one that waits, or that none does. */
    const whatChanged = () => {
      if (compared) return null;
      const opened = shown.review;
      const isOld = hasGoneOn(shown, subject);
      const stays = `What stands below is still what you opened${shown.page === subject.page ? ", and what you have filled in is kept" : ". The run as it is now has another page, so copy what you want to keep"}.`;
      const show = (what: string) => Button(h, { variant: "outline", size: "xs" }).on("click", Message.WantedNew()).children(what);
      if (review === null && (h.props.entry !== undefined || opened !== null)) {
        const why = "It has been answered, or the run has moved on and asks for it again if it still needs it.";
        return isOld ? notice(h, "This review no longer waits", `${why} ${stays}`, show("Show the run as it is now")) : notice(h, "This review no longer waits", `${why} The run as it is now is below.`);
      }
      if (!isOld) return null;
      return opened === null || review === null || opened.name === review.name
        ? notice(h, "This work was made again since you opened it", `The run was sent back or went on without you. ${stays} Look at the new version before you decide.`, show("Show the new version"))
        : notice(h, "Another review of this run waits now", `It is "${review.name}". The one you began on, "${opened.name}", no longer waits. ${stays} Look at the new version before you decide.`, show("Show the new version"));
    };

    return h.div.class("space-y-4").children(
      h.header.class("flex flex-wrap items-center justify-between gap-2").children(
        h.div.class("flex min-w-0 flex-wrap items-center gap-2").children(
          !compared && StatusBadge(h, run.status),
          h.h2.ref(Title).attr("tabindex", "-1").class("min-w-0 break-words text-sm font-medium outline-none").children(run.title),
          h.span.class("font-mono text-xs text-muted-foreground").children(run.factoryId),
          run.workspaceId !== undefined && WorkspaceBadge(h, run.workspaceId),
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
      why !== null && OutOfDate(h, { why, onRetry: Message.Retried() }),
      whatChanged(),
      settings.mode === "blind-comparison" && !compared &&
        (pair === "early" && compareWith !== null
          ? notice(h, "Another of this title is there now", "Skip this one to compare the two, or judge it by itself now.")
          : stillMaking > 0 && notice(h, `${stillMaking} more of this title ${stillMaking === 1 ? "is" : "are"} still being made`, "Skip this one to compare it when the other is there, or judge it by itself now.")),
      !compared && noSurface !== null && notice(h, "This review's own surface can't be shown", `${noSurface}. The run's files are shown in its place.`),
      // By its key it is the same page when the two are opened again, with all that was written of each.
      !compared ? page() : typeof pair === "string" ? loading(h) : RunComparison(h, { key: pair.withRunId, props: { comparisonId: pair.comparisonId, canOpenAnew: true }, onEmit: { WentOn: () => Message.Compared(), WantedNew: () => Message.WantedNewPair() } }),
      model.form === "settings" && ReviewSettingsForm(h, { props: { factoryId: run.factoryId, settings, page: chosen.page?.file ?? null }, onEmit: { Closed: () => Message.Closed() } }),
      model.form === "compare" && CompareWith(h, { props: { runId: run.id, factoryId: run.factoryId, title: run.title }, onEmit: { Closed: () => Message.Closed() } }),
    );
  },
});
