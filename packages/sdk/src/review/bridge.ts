/**
 * How a review's own surface and the workbench talk, and the document the surface runs in.
 *
 * The surface is HTML and CSS of the workflow's own, in a frame that shares nothing with the workbench: it has another
 * origin, so no sign-in, storage or page of the workbench is within its reach, and its policy lets it load nothing but
 * the run's own files. Scripts, styles, `@keyframes`, SVG, canvas and WebGL in it run as they are written.
 *
 * It is told what there is to judge, and says what the reviewer did with it, through `window.review`:
 *
 * ```html
 * <ol id="scenes"></ol>
 * <script>
 *   review.onContext(({ show, files, review: waits }) => {
 *     scenes.replaceChildren(...show.scenes.map((scene, index) => {
 *       const item = document.createElement("li");
 *       item.textContent = scene.title;
 *       item.onclick = () => {
 *         review.setData({ flagged: [index] });
 *         review.setNote(`Scene ${index + 1} is too dark`);
 *         if (waits?.steps.includes("storyboard")) review.pickStep("storyboard");
 *       };
 *       return item;
 *     }));
 *   });
 * </script>
 * ```
 *
 * `review.context` is what it was last told, or null before the first time. The same arrives as the events
 * `factorify:init` and `factorify:update` of its window. The frame is as high as the document, which `review.resize()`
 * measures again; give it a number to say the height yourself. The keys of the verdict (G, R, B and N) still work
 * while the surface has the focus, unless it handles them or they are typed into a field.
 */
import { Schema } from "effect";
import { AnnotationDataSchema, ReviewAttachmentSchema, ReviewSubjectSchema } from "../protocol";

/** How the workbench looks, for a surface that wants to look like it. */
export const SurfaceThemeSchema = Schema.Struct({
  scheme: Schema.Literals(["light", "dark"]),
  font: Schema.String,
  /** Its colours and the radius of its corners, by the names of its CSS variables, such as `--foreground`. The surface's `:root` has them too. */
  colours: Schema.Record(Schema.String, Schema.String),
});
export type SurfaceTheme = typeof SurfaceThemeSchema.Type;

/** What a surface is told about: the run, the review that waits, what the workflow shows, the run's files and what the reviewer attached. */
export const SurfaceSubjectSchema = Schema.Struct({
  run: ReviewSubjectSchema.fields.run,
  review: ReviewSubjectSchema.fields.review,
  show: Schema.Json,
  /** Every file of the run, with the address the surface can load it from. */
  files: ReviewSubjectSchema.fields.files,
  attachments: Schema.Array(ReviewAttachmentSchema),
});
export type SurfaceSubject = typeof SurfaceSubjectSchema.Type;

/** What the workbench tells a surface: `init` once it has loaded, and `update` whenever any of it has changed. */
export const ToSurfaceSchema = Schema.Struct({ type: Schema.Literals(["init", "update"]), ...SurfaceSubjectSchema.fields, theme: SurfaceThemeSchema });
export type ToSurface = typeof ToSurfaceSchema.Type;

/** The keys of the verdict, which a surface hands on while it has the focus. */
export const VERDICT_KEYS = ["g", "r", "b", "n"] as const;

/** The most a surface may ask for as its height, in CSS pixels. */
export const MAX_SURFACE_HEIGHT = 20_000;

/** What a surface tells the workbench. Anything else it posts is left unheard. */
export const FromSurfaceSchema = Schema.Union([
  /** It has loaded, and wants to be told what there is to judge. `window.review` says so by itself. */
  Schema.Struct({ type: Schema.Literal("ready") }),
  /** How high its document is, so that the frame is as high and neither scrolls. */
  Schema.Struct({ type: Schema.Literal("resize"), height: Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: MAX_SURFACE_HEIGHT }))) }),
  /** Fields that go with the verdict, as the page's own (`data`). They are added to those it set before. */
  Schema.Struct({ type: Schema.Literal("setData"), data: AnnotationDataSchema }),
  /** The step to send the run back to. One the review does not offer is ignored. */
  Schema.Struct({ type: Schema.Literal("pickStep"), step: Schema.String }),
  /** Writes the note, in place of what stands there. The reviewer can still change it. */
  Schema.Struct({ type: Schema.Literal("setNote"), note: Schema.String }),
  /** A key of the verdict that was pressed in the surface. */
  Schema.Struct({ type: Schema.Literal("key"), key: Schema.Literals(VERDICT_KEYS) }),
]);
export type FromSurface = typeof FromSurfaceSchema.Type;

/**
 * What runs in the surface before anything of its own: `window.review`, the height it reports, the theme on its `:root`,
 * and the keys of the verdict. It answers only to the page that framed it, and posts to nobody else.
 */
const BRIDGE = (hostOrigin: string): string => `(() => {
  const host = window.parent;
  const send = (message) => host.postMessage(message, ${JSON.stringify(hostOrigin)});
  const root = document.documentElement;
  const listeners = new Set();
  let context = null;
  const measured = () => Math.ceil(root.getBoundingClientRect().height);
  const review = {
    get context() { return context; },
    onContext(listener) { listeners.add(listener); if (context !== null) listener(context); return () => listeners.delete(listener); },
    setData(data) { send({ type: "setData", data }); },
    pickStep(step) { send({ type: "pickStep", step }); },
    setNote(note) { send({ type: "setNote", note }); },
    resize(height) { send({ type: "resize", height: typeof height === "number" ? height : measured() }); },
  };
  Object.defineProperty(window, "review", { value: Object.freeze(review) });
  window.addEventListener("message", (event) => {
    const told = event.data;
    if (event.source !== host || told === null || typeof told !== "object" || (told.type !== "init" && told.type !== "update")) return;
    context = told;
    root.style.colorScheme = told.theme.scheme;
    root.style.fontFamily = told.theme.font;
    for (const [name, value] of Object.entries(told.theme.colours)) root.style.setProperty(name, value);
    for (const listener of listeners) listener(told);
    window.dispatchEvent(new CustomEvent("factorify:" + told.type, { detail: told }));
  });
  window.addEventListener("keydown", (event) => {
    const { key, target } = event;
    const typed = target instanceof Element && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || typed) return;
    if (${JSON.stringify(VERDICT_KEYS)}.includes(key.toLowerCase())) send({ type: "key", key: key.toLowerCase() });
  });
  if (typeof ResizeObserver === "function") new ResizeObserver(() => review.resize()).observe(root);
  window.addEventListener("load", () => review.resize());
  send({ type: "ready" });
})();`;

/** Text as it may stand in the page between tags of its own kind: nothing in it closes the tag it is in. */
const within = (tag: "script" | "style", text: string): string => text.replaceAll(new RegExp(`</(${tag})`, "gi"), "<\\/$1");

/** Where the surface may load pictures, films and sounds from: nowhere but these, and what it makes itself. */
const mediaFrom = (media: ReadonlyArray<string>): string => ["data:", "blob:", ...media].join(" ");

/**
 * The policy of a surface. Its own inline scripts and styles run. Pictures, films and sounds load from `media` alone,
 * and nothing else loads at all: no script, style or font from elsewhere, no request from a script, no frame, no form.
 *
 * This keeps the workbench's sign-in from a surface. It does not keep a surface from sending what it is shown away
 * by WebRTC, which no directive of a policy forbids in today's browsers: a surface is trusted as its workflow is.
 */
export const surfacePolicy = (media: ReadonlyArray<string>): string =>
  [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src ${mediaFrom(media)}`,
    `media-src ${mediaFrom(media)}`,
    "font-src data:",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");

/** What the frame of a surface may do: run scripts, and nothing else. Without `allow-same-origin` it is a stranger to the workbench. */
export const SURFACE_SANDBOX = "allow-scripts";

/** The folder of an address, which a policy can name: `https://host/v1/artifacts/run_1/`. Undefined for what is no address. */
const folderOf = (url: string, base: string): string | undefined => {
  if (!URL.canParse(url, base)) return undefined;
  const { origin, pathname, protocol } = new URL(url, base);
  // What a surface makes itself (`data:` and `blob:`) is allowed already, and has no folder.
  if (protocol !== "https:" && protocol !== "http:") return undefined;
  const folder = `${origin}${pathname.slice(0, pathname.lastIndexOf("/") + 1)}`;
  // What would end the list of a policy, or the attribute it stands in, names no folder.
  return /[\s;,'"<>]/.test(folder) ? undefined : folder;
};

/** The folders these files are served from, for the policy of the surface that may show them. `base` is the address of the workbench. */
export const mediaFolders = (files: ReadonlyArray<{ readonly url: string }>, base: string): ReadonlyArray<string> =>
  [...new Set(files.flatMap(({ url }) => folderOf(url, base) ?? []))].sort();

/** A file's address as the surface can load it: whole, as the surface has no address of its own to complete it with. */
export const absoluteUrl = (url: string, base: string): string => (URL.canParse(url, base) ? new URL(url, base).href : url);

/**
 * The document of a surface: its policy first, then the bridge, then the workflow's CSS and HTML as they are.
 * `origin` is the workbench's, the only one the surface posts to. `media` are the folders it may load files from.
 */
export const surfaceDocument = (
  { html, css = "" }: { readonly html: string; readonly css?: string | undefined },
  { origin, media }: { readonly origin: string; readonly media: ReadonlyArray<string> },
): string =>
  [
    "<!doctype html>",
    '<html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${surfacePolicy(media)}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<script>${within("script", BRIDGE(origin))}</script>`,
    "<style>html { color: var(--foreground, CanvasText); background: transparent; } body { margin: 0; }</style>",
    `<style>${within("style", css)}</style>`,
    "</head><body>",
    html,
    "</body></html>",
  ].join("\n");
