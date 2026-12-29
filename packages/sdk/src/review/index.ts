/**
 * Write the page a factory's runs are reviewed on. It is an Effect UI component in
 * `verticals/<name>/review/<factory-id>.ts`:
 *
 * ```ts
 * const Message = UiSchema.TaggedEnum({ PickedLikeness: { score: Schema.NullOr(Schema.Number) }, Decided: { event: ReviewEvents } });
 *
 * export default reviewPage(
 *   Html.component({
 *     name: "FilmReview",
 *     props: ReviewProps,
 *     events: ReviewEvents,
 *     model: Schema.Struct({ likeness: Schema.NullOr(Schema.Number) }),
 *     message: Message,
 *   }).make({
 *     init: () => ({ likeness: null }),
 *     update: {
 *       PickedLikeness: ($, { score }) => $.evolve({ likeness: score }),
 *       Decided: ($, { event }) => $.emit(event),
 *     },
 *     view: (h, model) =>
 *       h.div(
 *         Media(h, { files: h.props.main, autoPlay: h.props.settings.autoPlay }),
 *         Score(h, { label: "Likeness", of: 5, score: model.likeness, onPick: (score) => Message.PickedLikeness({ score }) }),
 *         Decision(h, { props: { ...h.props, data: model }, onEmit: (event) => Message.Decided({ event }) }),
 *       ),
 *   }),
 * );
 * ```
 *
 * The workbench gives it the run and sends its answer. Its own fields (`data`) are kept with the verdict, next to
 * everyone else's annotations, and the workflow is given them too. `h.div` and Tailwind's classes do the rest.
 *
 * `Decision` also takes the pictures and films a reviewer attaches. Hand its events on as above: the workbench uploads the
 * files, and gives them back as `attachments` of the props.
 *
 * A review can bring a surface of its own instead, without a page in the workbench: HTML and CSS that the workflow
 * gives with `ForReview`, drawn in a frame beside the verdict. `bridge.ts` says what such a surface can do. A page
 * of your own can place it with `Surface`.
 *
 * The same file can export `compare`, the page two results are compared on: see `comparePage`.
 */
export {
  type Annotation,
  type ReviewAttachment,
  type ReviewFile,
  type ReviewSettings,
  type ReviewStep,
  type ReviewSubject,
  type ReviewSurface,
  type Side,
  SideSchema,
} from "../protocol";
export { Attached } from "./attachments";
export { type FromSurface, FromSurfaceSchema, type SurfaceSubject, type SurfaceTheme, surfaceDocument, surfacePolicy, type ToSurface, ToSurfaceSchema } from "./bridge";
export { type CompareEvent, CompareEvents, ComparePage, comparePage, CompareProps, Preference, Sides, standardComparison } from "./compare";
export { Press, Score, Section, Ticks, toggled } from "./controls";
export { Decision } from "./decision";
export { FileLink, Media, MediaTime, mediaTime, PlayMedia, playMedia } from "./media";
export { type ReviewEvent, ReviewEvents, ReviewPage, reviewPage, ReviewProps } from "./page";
export { standardPage } from "./standard";
export { Surface, SurfaceBridge, type SurfaceEvent, SurfaceEvents } from "./surface";
export { Earlier, savedFields, Scores, Steps, stepValue, Value } from "./values";
