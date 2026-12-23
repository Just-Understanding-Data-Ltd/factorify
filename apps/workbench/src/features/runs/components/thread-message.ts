/** What was said in a conversation: a person's words in a bubble on the right, and the agent's as plain text on the page. */
import { AttachmentRefSchema } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { CodeBlock } from "@wb/components/shared/code-block";
import { CopyButton } from "@wb/components/shared/copy-button";
import { MarkdownText, openingWords } from "@wb/components/shared/markdown";
import { Button } from "@wb/components/ui/button";
import { fmtBytes, fmtDateTime, isJson, parseJsonSafe, prettyJson } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { ChevronDownIcon, FileTextIcon, GitBranchIcon } from "@wb/lib/icons";
import type { AgentMessageRow } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";
const BUBBLE = "min-w-0 max-w-[80%] rounded-2xl bg-foreground/[0.07] text-foreground max-sm:max-w-[92%]";
/** What can be done with a message shows with the pointer on it, and always where there is no pointer. */
const META =
  "flex items-center gap-1 text-xs tabular-nums text-muted-foreground opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 group-focus-within/message:opacity-100 group-hover/message:opacity-100";

const Attachments = <Msg>(h: Html.H<Msg>, message: AgentMessageRow) => {
  const files = parseJsonSafe(Schema.Array(AttachmentRefSchema), message.attachments_json, []);
  if (files.length === 0) return null;
  const shape = "rounded-2xl object-cover text-xs text-muted-foreground ring-1 ring-foreground/12 ring-inset";
  const size = files.length === 1 ? "h-48 w-auto max-w-full" : "h-36 w-full";
  return h.div.class(files.length === 1 ? "flex max-w-[80%]" : "grid w-80 max-w-full grid-cols-2 gap-1.5").children(
    files.map(({ artifactId, mimeType, mediaUrl, filename, bytes }) =>
      mimeType.startsWith("video/")
        ? h.video.key(artifactId).attrs({ src: mediaUrl, controls: "", playsinline: "", preload: "metadata", title: filename }).class(cn(shape, size, "bg-black"))
        : h.a
            .key(artifactId)
            .attrs({ href: mediaUrl, target: "_blank", rel: "noreferrer", title: `${filename}, ${fmtBytes(bytes)}` })
            .class(cn("block rounded-2xl", FOCUS))
            .children(h.img.attrs({ src: mediaUrl, alt: filename }).class(cn(shape, size))),
    ),
  );
};

const time = <Msg>(h: Html.H<Msg>, iso: string) => h.span.class("px-1.5").children(fmtDateTime(iso));

/** More than what is worth its place while the rest of the thread is read. */
const isTall = (text: string) => text.length > 900 || text.split("\n").length > 10;

/** What a person wrote to the agent. */
export const PersonMessage = <Msg>(h: Html.H<Msg>, { message, open, onToggle }: { readonly message: AgentMessageRow; readonly open: boolean; readonly onToggle: () => Msg }) => {
  const text = message.content_text;
  const tall = isTall(text);
  return h.div.class("group/message flex flex-col items-end gap-1 pb-4").attr("data-said-by", "person").children(
    h.h3.class("sr-only").children("You"),
    Attachments(h, message),
    text === ""
      ? null
      : h.div.class(cn(BUBBLE, "p-3")).children(
          h.div.class(cn(tall && !open && "max-h-44 overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-1.75rem),transparent)]")).children(MarkdownText(h, { id: message.id, text, breaks: true })),
          tall
            ? h.button
                .attrs({ type: "button", "aria-expanded": open ? "true" : "false" })
                .class(cn("mt-1 rounded-md px-1 text-xs text-muted-foreground transition-colors hover:text-foreground", FOCUS))
                .on("click", onToggle)
                .children(open ? "Show less" : "Show full message")
            : null,
        ),
    h.div.class(cn(META, "pe-1")).children(time(h, message.created_at), text === "" ? null : CopyButton(h, { key: message.id, props: { text, label: "Copy message" } })),
  );
};

/** What a step of the workflow asked, which nobody typed: one line, and all of it when it is opened. */
export const StepPrompt = <Msg>(h: Html.H<Msg>, { message, open, onToggle }: { readonly message: AgentMessageRow; readonly open: boolean; readonly onToggle: () => Msg }) =>
  h.div.class("group/message flex flex-col items-end gap-1 pb-4").attr("data-said-by", "step").children(
    Attachments(h, message),
    h.div.class(cn(BUBBLE, open && "w-full")).children(
      h.button
        .attrs({ type: "button", "aria-expanded": open ? "true" : "false" })
        .class(cn("flex w-full min-w-0 items-center gap-1.5 rounded-2xl px-3 py-2 text-left text-sm", FOCUS))
        .on("click", onToggle)
        .children(
          Icon(h, FileTextIcon, { class: "size-4 shrink-0 text-muted-foreground" }),
          h.span.class("shrink-0 text-muted-foreground").children("The step asked"),
          h.span.class("min-w-0 flex-1 truncate text-foreground/90").children(open ? "" : openingWords(message.content_text.slice(0, 400))),
          Icon(h, ChevronDownIcon, { class: cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-200", open && "rotate-180") }),
        ),
      open ? h.div.attrs({ tabindex: "0", role: "region", "aria-label": "What the step asked" }).class(cn("max-h-96 overflow-auto rounded-2xl px-3 pb-3 [scrollbar-width:thin]", FOCUS)).children(MarkdownText(h, { id: message.id, text: message.content_text, breaks: true })) : null,
    ),
    h.div.class(cn(META, "pe-1")).children(time(h, message.created_at), CopyButton(h, { key: message.id, props: { text: message.content_text, label: "Copy message" } })),
  );

/** Most steps ask for data, which an agent writes on one line. */
const Answered = <Msg>(h: Html.H<Msg>, { id, content_text: text }: AgentMessageRow) => {
  if (text === "") return h.p.class("text-sm text-muted-foreground").children("The answer is empty.");
  return /^\s*[[{]/.test(text) && isJson(text) ? CodeBlock(h, { key: `${id}:data`, title: "json", code: prettyJson(text) }) : MarkdownText(h, { id, text });
};

/** What the agent answered. `onCopyFrom` begins a copy of the conversation that goes on from here. */
export const AgentAnswer = <Msg>(h: Html.H<Msg>, { message, agent, onCopyFrom }: { readonly message: AgentMessageRow; readonly agent: string; readonly onCopyFrom: (() => Msg) | undefined }) => {
  const text = message.content_text;
  return h.div.class("group/message min-w-0 px-1 pt-0.5 pb-4").attr("data-said-by", "agent").children(
    h.h3.class("sr-only").children(agent),
    Answered(h, message),
    h.div.class("mt-2 empty:hidden").children(Attachments(h, message)),
    h.div.class(cn(META, "-ml-1.5 mt-1.5")).children(
      text === "" ? null : CopyButton(h, { key: message.id, props: { text, label: "Copy answer" } }),
      onCopyFrom === undefined
        ? null
        : Button(h, { variant: "ghost", size: "icon-xs", class: "text-muted-foreground" })
            .attrs({ "aria-label": "Go on from here in a copy", title: "Go on from here in a copy" })
            .on("click", onCopyFrom)
            .children(Icon(h, GitBranchIcon)),
      time(h, message.created_at),
    ),
  );
};
