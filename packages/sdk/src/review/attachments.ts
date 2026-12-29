/** The pictures and films that go with what a reviewer says. */
import type { Html } from "effect/ui/html";
import type { ReviewAttachment } from "../protocol";
import { sizeOf } from "./media";

const FRAME = "rounded-lg bg-black object-cover ring-1 ring-border";

/** A picture or a film, small. A film shows where it begins. */
const Thumb = <M>(h: Html.H<M>, { name, url, mimeType }: ReviewAttachment) =>
  mimeType.startsWith("image/")
    ? h.img.attrs({ src: url, alt: name }).class(`size-16 ${FRAME}`)
    : h.video.attrs({ src: url, preload: "metadata", muted: "", playsinline: "", "aria-label": name }).class(`h-16 w-28 ${FRAME}`);

/**
 * What was attached, each a link to the whole of it. With `onRemove`, each can be taken off again:
 * `Attached(h, attachments, (artifactId) => Message.RemovedFile({ artifactId }))`.
 */
export const Attached = <M>(h: Html.H<M>, attachments: ReadonlyArray<ReviewAttachment>, onRemove?: (artifactId: string) => M) =>
  h.ul.class("flex flex-wrap gap-2").attr("aria-label", "Attached").children(
    attachments.map((attachment) => {
      const { artifactId, name, url, bytes } = attachment;
      return h.li.key(artifactId).class("relative").attr("title", `${name}, ${sizeOf(bytes)}`).children(
        h.a.attrs({ href: url, target: "_blank", rel: "noreferrer" }).class("block rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50").children(Thumb(h, attachment)),
        onRemove !== undefined &&
          h.button
            .attrs({ type: "button", "aria-label": `Remove ${name}` })
            .class("absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full border border-border bg-popover text-xs leading-none text-foreground/80 outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50")
            .on("click", () => onRemove(artifactId))
            .children("×"),
      );
    }),
  );
