import { RunEntrySchema } from "@factorify/sdk/protocol";
import { Media, Value } from "@factorify/sdk/review";
import { Schema } from "effect";
import { UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { SettingsRow } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { Skeleton } from "@wb/components/ui/skeleton";
import { ReviewQuery } from "@wb/features/review/queries";
import { artifactsIn, judgedIn, reviewWords } from "@wb/features/runs/run-waiting";
import { lastLoaded, whyNotLoaded } from "@wb/lib/results";
import { reviewRun } from "@wb/lib/routes";

/** The way to a review, wherever a page speaks of it. */
export const ReviewItButton = <Msg>(h: Html.H<Msg>, onReview: Msg) => Button(h, { size: "sm" }).on("click", () => onReview).children("Review it");

const Message = UiSchema.TaggedEnum({ Opened: {} });

/** A review that a run waits for: what there is to judge, and the way to do so. It reads the run as the review's page does. */
export const WaitingReview = Html.component({
  name: "WaitingReview",
  props: Schema.Struct({ runId: Schema.String, entry: RunEntrySchema }),
  model: Schema.Struct({}),
  message: Message,
  queries: { subject: { query: ReviewQuery, args: ({ props: { runId, entry } }) => ({ runId, entry: entry.name }) } },
}).make({
  init: () => ({}),
  update: { Opened: ($) => $.run(reviewRun($.props.runId, $.props.entry.name)) },
  view: (h) => {
    const { entry } = h.props;
    const row = (...shown: ReadonlyArray<View.Input<typeof Message.Type>>) => SettingsRow(h, { ...reviewWords(entry), control: ReviewItButton(h, Message.Opened()) }, ...shown);
    const subject = lastLoaded(h.queries.subject);
    if (subject === null) {
      const why = whyNotLoaded(h.queries.subject);
      if (why !== null) return row(h.p.class("text-xs text-muted-foreground").children(`What there is to judge could not be read: ${why}`));
      return row(artifactsIn(entry.show ?? null).length === 0 ? null : Skeleton(h, { class: "h-56 w-32 rounded-lg" }));
    }
    const { files, rest } = judgedIn(subject);
    if (files.length === 0 && rest === null) return row();
    return row(
      h.div.class("flex flex-wrap items-start gap-3").children(
        files.length === 0 ? null : Media(h, { files, preview: true }),
        rest === null ? null : h.div.attr("tabindex", "0").class("max-h-56 min-w-0 flex-1 basis-64 overflow-y-auto rounded-lg bg-muted/40 px-3 py-2 text-sm").children(Value(h, rest, subject.files)),
      ),
    );
  },
});
