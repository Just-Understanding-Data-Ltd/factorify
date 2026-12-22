/** What a review page is: a component that is given everything about one run, and answers with the reviewer's verdict. */
import { Schema } from "effect";
import { type Component, UiSchema } from "effect/ui";
import { RemarksSchema, ReviewSubjectSchema } from "../protocol";

/** What a review page is given. */
export const ReviewProps = Schema.Struct({
  ...ReviewSubjectSchema.fields,
  /** An answer is on its way, so another would be too many. */
  sending: Schema.Boolean,
});
export type ReviewProps = typeof ReviewProps.Type;

/** What a review page can answer. Each takes a note, tags and the page's own fields (`data`). */
export const ReviewEvents = UiSchema.TaggedEnum({
  /** Answers the review that waits, or calls a run that has ended good. */
  Approved: RemarksSchema.fields,
  /** Answers the review that waits, or calls a run that has ended bad. */
  Rejected: RemarksSchema.fields,
  /** Sends the run back to a step, which is given all of this. Without `to` it goes where the review says. */
  SentBack: { to: Schema.optional(Schema.String), ...RemarksSchema.fields },
  /** Keeps this without judging the run. */
  Noted: RemarksSchema.fields,
  /** Goes on to the next run. */
  Skipped: {},
});
export type ReviewEvent = typeof ReviewEvents.Type;

/** What a file in a vertical's `review` folder exports. */
export class ReviewPage {
  constructor(readonly component: Component.Mountable<ReviewProps, ReviewEvent>) {}
}

/** Makes a component the review page of its file: `export default reviewPage(...)`. It takes `ReviewProps` and emits `ReviewEvents`. */
export const reviewPage = (component: Component.Mountable<ReviewProps, ReviewEvent>): ReviewPage => new ReviewPage(component);
