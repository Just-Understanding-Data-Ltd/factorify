/** The review page of every factory that has none of its own, and of every review that brings a surface of its own. */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { AnnotationDataSchema, type ReviewSubject } from "../protocol";
import { Section } from "./controls";
import { AskedSchema, Decision } from "./decision";
import { FileLink, Media } from "./media";
import { ReviewEvents, reviewPage, ReviewProps } from "./page";
import { Surface, SurfaceEvents } from "./surface";
import { Earlier, Scores, Steps, Value } from "./values";

const Message = UiSchema.TaggedEnum({ Decided: { event: ReviewEvents }, SurfaceAsked: { event: SurfaceEvents } });

/** What to judge besides the media: what the review shows, or what the last step made when there is nothing else to see. */
const shownIn = ({ main, show, steps }: ReviewSubject) => show ?? (main.length === 0 ? ([...steps].reverse().find(({ kind, error }) => kind !== "eval" && error === null)?.value ?? null) : null);

/** Whether the review asks about something else than the media, which are only the run's newest then. */
const asksAboutOther = ({ main, show }: ReviewSubject) => show !== null && !main.some(({ name }) => JSON.stringify(show).includes(name));

const fitsData = Schema.is(AnnotationDataSchema);

export const StandardReview = Html.component({
  name: "StandardReview",
  props: ReviewProps,
  model: Schema.Struct({
    /** The fields the surface has set so far, which go with the verdict. */
    data: Schema.JsonObject,
    /** What the surface last had done for the reviewer; `turn` counts them. */
    asked: Schema.NullOr(AskedSchema),
  }),
  message: Message,
  events: ReviewEvents,
}).make({
  init: () => ({ data: {}, asked: null }),
  update: {
    Decided: ($, { event }) => $.emit(event),
    SurfaceAsked: ($, { event }) => {
      const turn = ($.model.asked?.turn ?? 0) + 1;
      return SurfaceEvents.match(event, {
        // More than an answer can carry is not taken, and what was set before stays.
        SetData: ({ data }) => {
          const merged = { ...$.model.data, ...data };
          return fitsData(merged) ? $.evolve({ data: merged }) : $.model;
        },
        PickedStep: ({ step }) => $.evolve({ asked: { turn, to: step } }),
        SetNote: ({ note }) => $.evolve({ asked: { turn, note } }),
        Pressed: ({ key }) => $.evolve({ asked: { turn, key } }),
      });
    },
  },
  view: (h, model) => {
    const { annotations, attachments, files, main, review, run, settings, show, steps, surface } = h.props;
    const shown = shownIn(h.props);
    // A surface stands in place of the media, which are then among the other files.
    const others = files.filter(({ name }) => surface !== null || main.every((file) => file.name !== name));
    const media = (autoPlay: boolean) => main.length > 0 && Media(h, { files: main, autoPlay });
    const mediaLast = asksAboutOther(h.props);
    const decision = { ...h.props, ...(Object.keys(model.data).length > 0 ? { data: model.data } : {}), ...(model.asked ? { asked: model.asked } : {}) };
    return h.div.class("grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]").children(
      surface === null
        ? h.div.class("min-w-0 space-y-4").children(
            !mediaLast && media(settings.autoPlay),
            shown !== null && Section(h, "To review").children(h.div.class("max-h-[70vh] overflow-y-auto").children(Value(h, shown, files))),
            mediaLast && media(false),
          )
        : h.div.class("min-w-0 space-y-4").children(
            "html" in surface
              ? Surface(h, { props: { surface, run, review, show, files, attachments }, onEmit: (event) => Message.SurfaceAsked({ event }) })
              : h.p.class("rounded-xl border border-border bg-card p-3 text-sm text-muted-foreground").attr("aria-busy", "true").children(`Loading ${surface.file}`),
          ),
      h.div.class("space-y-4 lg:row-span-2").children(Decision(h, { props: decision, onEmit: (event) => Message.Decided({ event }) }), Earlier(h, annotations)),
      h.div.class("min-w-0 space-y-4").children(
        Scores(h, steps),
        Section(h, "Asked for").children(Value(h, run.input, files)),
        Steps(h, { steps, files }),
        others.length > 0 && Section(h, "Other files").children(h.ul.class("space-y-1").children(others.map((file) => h.li.key(file.url).children(FileLink(h, file))))),
      ),
    );
  },
});

export const standardPage = reviewPage(StandardReview);
