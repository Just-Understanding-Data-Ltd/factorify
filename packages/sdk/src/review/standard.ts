/** The review page of every factory that has none of its own. */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type { ReviewSubject } from "../protocol";
import { Section } from "./controls";
import { Decision } from "./decision";
import { FileLink, Media } from "./media";
import { ReviewEvents, reviewPage, ReviewProps } from "./page";
import { Earlier, Scores, Steps, Value } from "./values";

const Message = UiSchema.TaggedEnum({ Decided: { event: ReviewEvents } });

/** What to judge besides the media: what the review shows, or what the last step made when there is nothing else to see. */
const shownIn = ({ main, show, steps }: ReviewSubject) => show ?? (main.length === 0 ? ([...steps].reverse().find(({ kind, error }) => kind !== "eval" && error === null)?.value ?? null) : null);

/** Whether the review asks about something else than the media, which are only the run's newest then. */
const asksAboutOther = ({ main, show }: ReviewSubject) => show !== null && !main.some(({ name }) => JSON.stringify(show).includes(name));

export const StandardReview = Html.component({ name: "StandardReview", props: ReviewProps, model: Schema.Struct({}), message: Message, events: ReviewEvents }).make({
  init: () => ({}),
  update: { Decided: ($, { event }) => $.emit(event) },
  view: (h) => {
    const { annotations, files, main, run, settings, steps } = h.props;
    const shown = shownIn(h.props);
    const others = files.filter(({ name }) => main.every((file) => file.name !== name));
    const media = (autoPlay: boolean) => main.length > 0 && Media(h, { files: main, autoPlay });
    const mediaLast = asksAboutOther(h.props);
    return h.div.class("grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]").children(
      h.div.class("min-w-0 space-y-4").children(
        !mediaLast && media(settings.autoPlay),
        shown !== null && Section(h, "To review").children(h.div.class("max-h-[70vh] overflow-y-auto").children(Value(h, shown, files))),
        mediaLast && media(false),
      ),
      h.div.class("space-y-4 lg:row-span-2").children(Decision(h, { props: h.props, onEmit: (event) => Message.Decided({ event }) }), Earlier(h, annotations)),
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
