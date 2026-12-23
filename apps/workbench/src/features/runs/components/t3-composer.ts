import { ATTACHMENT_ENDINGS } from "@factorify/application/control-plane/schemas";
import { AGENT_PROTOCOLS } from "@factorify/provider-registry/catalog";
import type { Html } from "effect/ui/html";
import { Button } from "@wb/components/ui/button";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { Textarea } from "@wb/components/ui/textarea";
import { fmtBytes } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { GitBranchIcon, PaperclipIcon, SendIcon, VideoIcon, XIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";
import type { AgentDrawerState } from "./agent-session-drawer";

/** What a person does to the turn they are writing. */
export interface ComposerActions<Msg> {
  readonly onPromptInput: (val: string) => Msg;
  readonly onProtocolChange: (protocol: string) => Msg;
  readonly onPickFiles: (files: ReadonlyArray<File>) => Msg;
  readonly onRemoveAttachment: (artifactId: string) => Msg;
  readonly onSetDragActive: (active: boolean) => Msg;
  readonly onSelectForkTurn: (turnIndex: number | null) => Msg;
  readonly onSubmit: (mode: "resume" | "fork") => Msg;
}

export const T3Composer = <Msg>(
  h: Html.H<Msg>,
  { state, protocol, ...opts }: ComposerActions<Msg> & {
    readonly state: Pick<AgentDrawerState, "prompt" | "forkFromTurn" | "attachments" | "uploading" | "submitting" | "dragActive" | "error">;
    readonly protocol: string;
  },
) =>
  h.div
    .class("p-3 border-t border-border/70 bg-zinc-950/95 shrink-0")
    .on("dragover", () => opts.onSetDragActive(true), { preventDefault: true })
    .on("dragleave", () => opts.onSetDragActive(false))
    .on("drop", ({ files }) => opts.onPickFiles(files), { preventDefault: true })
    .children(
      h.div
        .class(
          cn(
            "rounded-2xl border bg-zinc-900/80 shadow-lg transition-colors overflow-hidden",
            state.dragActive
              ? "border-sky-400 ring-2 ring-sky-400/30 bg-sky-950/30"
              : "border-border/80 focus-within:border-zinc-500",
          ),
        )
        .children(
          state.error
            ? h.div.class("px-3 py-1.5 bg-rose-950/50 border-b border-rose-500/30 text-xs text-rose-200").children(
                state.error,
              )
            : null,

          state.forkFromTurn !== null
            ? h.div.class("px-3 py-1.5 bg-violet-950/35 border-b border-violet-500/30 flex items-center justify-between text-[11px] text-violet-200").children(
                h.span.class("inline-flex items-center gap-1.5").children(
                  Icon(h, GitBranchIcon, { class: "size-3" }),
                  `Branching new session from turn ${state.forkFromTurn}`,
                ),
                h.button
                  .attr("type", "button")
                  .class("underline text-[10px]")
                  .on("click", () => opts.onSelectForkTurn(null))
                  .children("Cancel fork"),
              )
            : null,

          state.attachments.length > 0
            ? h.div.class("px-3 pt-2.5 flex flex-wrap gap-2").children(
                state.attachments.map((att) =>
                  h.div
                    .key(att.artifactId)
                    .class("group relative w-24 h-16 rounded-lg border border-border/80 bg-black overflow-hidden shrink-0")
                    .children(
                      att.mimeType.startsWith("video/")
                        ? h.div.class("w-full h-full flex flex-col items-center justify-center gap-0.5 text-[10px] text-sky-300 bg-zinc-950 px-1 text-center").children(
                            Icon(h, VideoIcon, { class: "size-4" }),
                            h.span.class("truncate w-full font-mono text-[9px]").children(att.filename),
                          )
                        : h.img
                            .attrs({ src: att.mediaUrl, alt: att.filename })
                            .class("w-full h-full object-cover"),
                      h.div.class("absolute inset-x-0 bottom-0 bg-black/70 px-1 py-0.5 text-[9px] font-mono text-zinc-300 truncate").children(
                        fmtBytes(att.bytes),
                      ),
                      h.button
                        .attr("type", "button")
                        .attr("aria-label", `Remove ${att.filename}`)
                        .class("absolute top-1 right-1 size-4 rounded-full bg-black/80 text-zinc-200 hover:bg-rose-600 flex items-center justify-center")
                        .on("click", () => opts.onRemoveAttachment(att.artifactId))
                        .children(Icon(h, XIcon, { class: "size-2.5" })),
                    ),
                ),
              )
            : null,

          h.div.class("px-2 pt-2").children(
            Textarea(h, {
              class: "border-0 bg-transparent dark:bg-transparent focus-visible:ring-0 min-h-[72px] text-xs resize-none px-1.5 py-1",
              props: { value: state.prompt },
              onUpdate: ({ value }) => opts.onPromptInput(value),
            }).attr(
              "placeholder",
              state.dragActive
                ? "Drop PNG, JPEG, WebP, MP4, or WebM files to attach..."
                : "Write to the agent, or drop images and videos here...",
            ),
          ),

          h.div.class("px-2.5 py-2 border-t border-border/50 flex flex-wrap items-center justify-between gap-2 bg-zinc-950/40").children(
            h.div.class("flex items-center gap-1.5").children(
              h.label.class("inline-flex items-center gap-1 cursor-pointer rounded-md border border-border/70 bg-zinc-900 px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:bg-zinc-800 transition-colors").children(
                Icon(h, PaperclipIcon, { class: "size-3.5" }),
                h.span.children(state.uploading ? "Uploading..." : "Attach"),
                h.input
                  .attrs({
                    type: "file",
                    accept: [...ATTACHMENT_ENDINGS.keys()].join(","),
                    multiple: "",
                  })
                  .class("sr-only")
                  .on("change", ({ files }) => opts.onPickFiles(files)),
              ),
              NativeSelect(h, {
                size: "sm",
                class: "h-7 w-44 text-[11px] font-mono bg-zinc-900",
                value: protocol,
                onChange: ({ value }) => opts.onProtocolChange(value),
              }).children(
                nativeSelectOptions(h, AGENT_PROTOCOLS),
              ),
            ),

            h.div.class("flex items-center gap-1.5").children(
              Button(h, { variant: "outline", size: "xs", class: "h-7", props: { disabled: state.submitting || state.uploading } })
                .on("click", () => opts.onSubmit("fork"))
                .children(Icon(h, GitBranchIcon, { class: "size-3" }), "Fork"),
              Button(h, { size: "xs", class: "h-7", props: { disabled: state.submitting || state.uploading } })
                .on("click", () => opts.onSubmit("resume"))
                .children(
                  Icon(h, SendIcon, { class: "size-3" }),
                  state.submitting ? "Sending..." : "Resume",
                ),
            ),
          ),
        ),
    );
