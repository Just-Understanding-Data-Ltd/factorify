/** A review's own surface on a page: the workflow's HTML and CSS in a frame of their own, and what it says to the page. */
import { Effect, Option, Ref, Schema, Stream } from "effect";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { AnnotationDataSchema } from "../protocol";
import {
  absoluteUrl,
  type FromSurface,
  FromSurfaceSchema,
  mediaFolders,
  SURFACE_SANDBOX,
  surfaceDocument,
  type SurfaceSubject,
  SurfaceSubjectSchema,
  type SurfaceTheme,
  type ToSurface,
  VERDICT_KEYS,
} from "./bridge";

/** What a surface says that a page acts on. That it has loaded is answered here. */
type Said = Exclude<FromSurface, { readonly type: "ready" }>;

/** What a surface is told, but for whether it is the first time. */
type Told = Omit<ToSurface, "type">;

/** The two ends of the talk with one surface. */
export interface SurfaceWire {
  /** What the surface posted. Nothing another window posted is among it. */
  readonly heard: Stream.Stream<FromSurface>;
  readonly tell: (message: ToSurface) => Effect.Effect<void>;
}

/**
 * The talk with a surface: it is told everything once it says it has loaded (`init`), and again whenever `told` has
 * something new (`update`). One that loads again, as its document changed, is told anew. What else it says comes out.
 */
export const talkWith = (wire: SurfaceWire, told: Stream.Stream<Told>): Stream.Stream<Said> =>
  Stream.unwrap(
    Effect.gen(function* () {
      /** `asked` once the surface has loaded with nothing to tell it yet, and `told` once it knows. */
      const talk = yield* Ref.make<{ readonly phase: "loading" | "asked" | "told"; readonly latest: Told | null }>({ phase: "loading", latest: null });
      const tell = (type: ToSurface["type"], subject: Told) => Effect.andThen(Ref.update(talk, (now) => ({ ...now, phase: "told" as const })), wire.tell({ type, ...subject }));
      const telling = told.pipe(
        Stream.mapEffect((subject) =>
          Effect.flatMap(Ref.getAndUpdate(talk, (now) => ({ ...now, latest: subject })), ({ phase }) => (phase === "loading" ? Effect.void : tell(phase === "asked" ? "init" : "update", subject))),
        ),
        Stream.drain,
      );
      const hearing = wire.heard.pipe(
        Stream.mapEffect((message): Effect.Effect<ReadonlyArray<Said>> => {
          if (message.type !== "ready") return Effect.succeed([message]);
          return Effect.as(
            Effect.flatMap(Ref.updateAndGet(talk, (now) => ({ ...now, phase: "asked" as const })), ({ latest }) => (latest === null ? Effect.void : tell("init", latest))),
            [],
          );
        }),
        Stream.flatMap((said) => Stream.fromIterable(said)),
      );
      return Stream.merge(hearing, telling);
    }),
  );

const decodeSaid = Schema.decodeUnknownOption(FromSurfaceSchema);

/** The colours and the radius the workbench's own parts are drawn with. */
const THEME_VARIABLES = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--primary",
  "--primary-foreground",
  "--destructive",
  "--border",
  "--input",
  "--ring",
  "--radius",
];

/** How the page around a frame looks, as its styles say now. */
const themeAround = (frame: HTMLIFrameElement): SurfaceTheme => {
  const root = frame.ownerDocument.documentElement;
  const style = frame.ownerDocument.defaultView?.getComputedStyle(root);
  const colours = THEME_VARIABLES.flatMap((name) => {
    const value = style?.getPropertyValue(name).trim() ?? "";
    return value === "" ? [] : [[name, value] as const];
  });
  const isDark = root.classList.contains("dark") || style?.colorScheme.trim() === "dark";
  return { scheme: isDark ? "dark" : "light", font: style?.fontFamily ?? "", colours: Object.fromEntries(colours) };
};

/** The subject as a surface can use it: with whole addresses, as it has none of its own to complete them with. */
const forSurface = ({ files, attachments, ...subject }: SurfaceSubject, base: string): SurfaceSubject => ({
  ...subject,
  files: files.map((file) => ({ ...file, url: absoluteUrl(file.url, base) })),
  attachments: attachments.map((attachment) => ({ ...attachment, url: absoluteUrl(attachment.url, base) })),
});

/** What one window posted to a page, as far as it is a message of a surface. What any other window posted is left out, whatever it says. */
export const heardFrom = (page: EventTarget, isFrom: (source: MessageEventSource) => boolean): Stream.Stream<FromSurface> =>
  Stream.fromEventListener<MessageEvent>(page, "message").pipe(
    Stream.flatMap(({ source, data }) => (source !== null && isFrom(source) ? Stream.fromIterable(Option.toArray(decodeSaid(data))) : Stream.empty)),
  );

/** The wire to the surface in a frame. Only what the frame's own window posts is heard. */
const wireOf = (frame: HTMLIFrameElement): SurfaceWire => {
  const page = frame.ownerDocument.defaultView;
  return {
    heard: page === null ? Stream.never : heardFrom(page, (source) => source === frame.contentWindow),
    // The surface has an origin of its own that has no name, so it cannot be addressed by one. Nothing in the message is a secret of the workbench.
    tell: (message) => Effect.sync(() => frame.contentWindow?.postMessage(message, "*")),
  };
};

/**
 * The bridge between a frame and the surface in it: tells the surface about the run, and reports what it says. It is
 * the `onMount` of the frame that `Surface` draws.
 */
export const SurfaceBridge = Mount.makeStream("Review.surface", { args: SurfaceSubjectSchema }, (frame: HTMLIFrameElement, _subject, subjects) =>
  talkWith(
    wireOf(frame),
    Stream.map(subjects, (subject) => ({ ...forSurface(subject, frame.ownerDocument.baseURI), theme: themeAround(frame) })),
  ),
);

const Message = UiSchema.TaggedEnum({ Said: { said: FromSurfaceSchema } });

/** What a surface asks of the page it is on. */
export const SurfaceEvents = UiSchema.TaggedEnum({
  /** Fields for the page's own (`data`), to add to those it has. */
  SetData: { data: AnnotationDataSchema },
  /** The step to send the run back to. */
  PickedStep: { step: Schema.String },
  /** A note to write in place of what stands there. */
  SetNote: { note: Schema.String },
  /** A key of the verdict that was pressed while the surface had the focus. */
  Pressed: { key: Schema.Literals(VERDICT_KEYS) },
});
export type SurfaceEvent = typeof SurfaceEvents.Type;

/** The address of the page, which the surface posts to and the run's files are served from. Tests have none. */
const pageAddress = (): string => (typeof location === "undefined" ? "http://localhost/" : location.href);

/** How high a surface is before it has said so. */
const FIRST_HEIGHT = 320;

/**
 * A surface of the review's own, for any page:
 *
 * ```ts
 * Surface(h, { props: { ...h.props, surface }, onEmit: (event) => Message.SurfaceAsked({ event }) })
 * ```
 *
 * It draws the workflow's HTML and CSS in a frame that can run scripts and nothing else: it is no part of the
 * workbench, and its policy lets it load only the run's files (see `bridge.ts`). The frame is as high as the surface
 * says it is. What the surface asks for comes out as `SurfaceEvents`, for the page to hand to its `Decision`.
 */
export const Surface = Html.component({
  name: "Surface",
  props: Schema.Struct({ ...SurfaceSubjectSchema.fields, surface: Schema.Struct({ html: Schema.String, css: Schema.optional(Schema.String) }) }),
  model: Schema.Struct({ height: Schema.Finite }),
  message: Message,
  events: SurfaceEvents,
}).make({
  init: () => ({ height: FIRST_HEIGHT }),
  update: {
    Said: ($, { said }) => {
      if (said.type === "resize") return $.evolve({ height: said.height });
      if (said.type === "setData") return $.emit(SurfaceEvents.SetData({ data: said.data }));
      if (said.type === "pickStep") return $.emit(SurfaceEvents.PickedStep({ step: said.step }));
      if (said.type === "setNote") return $.emit(SurfaceEvents.SetNote({ note: said.note }));
      return said.type === "key" ? $.emit(SurfaceEvents.Pressed({ key: said.key })) : $.model;
    },
  },
  view: (h, { height }) => {
    const { surface, ...subject } = h.props;
    const base = pageAddress();
    const media = mediaFolders([...subject.files, ...subject.attachments], base);
    return h.iframe
      .attrs({ title: `Review surface of ${subject.run.title}`, sandbox: SURFACE_SANDBOX, referrerpolicy: "no-referrer", srcdoc: surfaceDocument(surface, { origin: new URL(base).origin, media }) })
      .class("block w-full rounded-xl border border-border bg-card")
      .style({ height: `${height}px` })
      .onMount(SurfaceBridge(subject).pipe(Mount.map((said) => Message.Said({ said }))));
  },
});
