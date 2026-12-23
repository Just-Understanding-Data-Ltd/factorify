/** A run's films, sounds and pictures, and where a film is. */
import { Effect, Option, Schema } from "effect";
import { Command, Renderer } from "effect/ui";
import { Html } from "effect/ui/html";
import type { ReviewFile } from "../protocol";

const Film = Html.ref("Media.film", "video");
const Sound = Html.ref("Media.sound", "audio");

/** The player of a file that `Media` shows. */
const playerOf = (file: string) =>
  Renderer.Refs.use((refs) =>
    Effect.flatMap(refs.lookup(Film.at(file)), (film) => (Option.isSome(film) ? Effect.succeed(film) : refs.lookup(Sound.at(file)))),
  );

/** The command behind `mediaTime`, for a scene's `.resolve(MediaTime, 12.5)`. */
export const MediaTime = Command.make("Review.mediaTime", { args: { file: Schema.String } }, ({ file }) =>
  Effect.map(playerOf(file), (player) => (Option.isSome(player) ? player.value.currentTime : 0)),
);

/** The command behind `playMedia`. */
export const PlayMedia = Command.make("Review.playMedia", { args: { file: Schema.String, from: Schema.Number } }, ({ file, from }) =>
  Effect.flatMap(playerOf(file), (player) => {
    if (Option.isNone(player)) return Effect.void;
    const media = player.value;
    media.currentTime = from;
    media.scrollIntoView({ block: "nearest" });
    // A browser may refuse to play before the reviewer has pressed anything; the film is at the right place even so.
    return Effect.ignore(Effect.tryPromise(() => media.play()));
  }),
);

/** Asks how far a film or sound that `Media` shows has played, in seconds: `$.run(mediaTime(film, (seconds) => Message.Marked({ seconds })))`. */
export const mediaTime = <M>({ name }: Pick<ReviewFile, "name">, f: (seconds: number) => M) => MediaTime.make({ file: name }).pipe(Command.map(f));

/** Plays a film or sound that `Media` shows from a time in seconds, and brings it into view: `$.run(playMedia(film, mark.seconds))`. */
export const playMedia = ({ name }: Pick<ReviewFile, "name">, from: number) => PlayMedia.make({ file: name, from }).pipe(Command.asNoop);

/** A file to look at. What was measured of it is left out where nobody may know it, as in a comparison. */
type Shown = Pick<ReviewFile, "name" | "url" | "mimeType"> & Partial<ReviewFile>;

/** The name a file was stored under: the end of its address. */
export const storedName = (uri: string): string => uri.slice(uri.lastIndexOf("/") + 1);

export const sizeOf = (bytes: number): string => (bytes < 1_000_000 ? `${Math.ceil(bytes / 1000)} kB` : `${(bytes / 1_000_000).toFixed(1)} MB`);

const factsOf = ({ width = null, height = null, seconds = null, bytes }: Shown): string =>
  [width !== null && height !== null ? `${width} x ${height}` : null, seconds === null ? null : `${seconds.toFixed(1)} s`, bytes === undefined ? null : sizeOf(bytes)].filter((fact) => fact !== null).join(", ");

/** A link to a file, with its size and what was measured of it. */
export const FileLink = <M>(h: Html.H<M>, file: Shown) =>
  h.span.class("text-xs text-muted-foreground").children(
    h.a.attrs({ href: file.url, target: "_blank", rel: "noreferrer" }).class("text-foreground underline underline-offset-4").children(file.name),
    ` ${factsOf(file)}`,
  );

/** How a file is drawn: a film or picture in its frame, and a sound. */
interface Drawn {
  readonly frame: string;
  readonly shape?: Record<string, string>;
  readonly sound: string;
  readonly preload: string;
}
const PAGE: Drawn = { frame: "max-h-[70vh] w-full rounded-xl bg-black object-contain", sound: "w-full", preload: "auto" };

/** A few lines high, and as wide as that makes it. One that was measured has its shape before it is there. */
const previewOf = ({ width, height }: Shown): Drawn => ({
  frame: "max-w-full rounded-lg bg-black object-contain",
  shape: width && height ? { "aspect-ratio": `${width} / ${height}`, width: `${(14 * width) / height}rem` } : { height: "14rem" },
  sound: "w-72 max-w-full",
  preload: "metadata",
});

const Player = <M>(h: Html.H<M>, { mimeType, name, url }: Shown, { frame, shape = {}, sound, preload }: Drawn, autoPlay = false) => {
  const plays = { src: url, controls: "", preload, ...(autoPlay ? { autoplay: "" } : {}) };
  if (mimeType.startsWith("video/")) return h.video.ref(Film.at(name)).attrs({ ...plays, playsinline: "" }).class(frame).style(shape);
  if (mimeType.startsWith("audio/")) return h.audio.ref(Sound.at(name)).attrs(plays).class(sound);
  if (mimeType.startsWith("image/")) return h.img.attrs({ src: url, alt: name }).class(frame).style(shape);
  return null;
};

/**
 * Films, sounds and pictures to look at: one fills the page's width, several can be scrolled through. Only the
 * first plays by itself. A `preview` has them small, for a page that is about something else.
 */
export const Media = <M>(
  h: Html.H<M>,
  { files, autoPlay = false, preview = false }: { readonly files: ReadonlyArray<Shown>; readonly autoPlay?: boolean; readonly preview?: boolean },
) =>
  preview
    ? h.div.class("flex max-w-full items-start gap-3 overflow-x-auto").children(
        files.map((file) => h.figure.key(file.url).class("max-w-full shrink-0").children(Player(h, file, previewOf(file)) ?? FileLink(h, file))),
      )
    : h.div.class("flex snap-x snap-mandatory items-start gap-3 overflow-x-auto").children(
        files.map((file, index) =>
          h.figure
            .key(file.url)
            .class(files.length > 1 ? "w-5/6 shrink-0 snap-center space-y-1" : "w-full space-y-1")
            .children(Player(h, file, PAGE, autoPlay && index === 0), h.figcaption.children(FileLink(h, file))),
        ),
      );
