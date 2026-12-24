/**
 * Where a person writes to an agent. The message sends the run back to the step of the conversation, where the agent
 * answers it, or into a copy of the conversation, which then goes its own way.
 */
import { ATTACHMENT_ENDINGS, AgentProtocolSchema, AttachmentRefSchema } from "@factorify/application/control-plane/schemas";
import { AGENT_PROTOCOLS, infoForProtocol } from "@factorify/provider-registry/catalog";
import { Option, Schema } from "effect";
import { UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ContextMeter } from "@wb/components/shared/conversation-marks";
import { ProviderLogo } from "@wb/components/shared/provider-logo";
import { Button } from "@wb/components/ui/button";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { Textarea } from "@wb/components/ui/textarea";
import { type Draft, DraftSchema, emptyDraft, isBlank, messageOf } from "@wb/features/runs/agent-turn";
import { ResumeRunCommand, UploadAttachmentsCommand } from "@wb/features/runs/queries";
import { ContextUseSchema } from "@wb/lib/conversations";
import { untilAnswered } from "@wb/lib/field-schemas";
import { fmtBytes, fmtDateTime } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { ArrowUpIcon, FileIcon, GitBranchIcon, InfoIcon, Loader2Icon, PaperclipIcon, VideoIcon, XIcon } from "@wb/lib/icons";
import { answeredBy } from "@wb/lib/results";
import { cn } from "@wb/lib/utils";

const Copy = DraftSchema.fields.copy;

const Message = UiSchema.TaggedEnum({
  Typed: { text: Schema.String },
  /** The field was reached with a finger, so the keyboard is on the screen and its return key makes a new line. */
  Touched: {},
  DraggedOver: { over: Schema.Boolean },
  PickedFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  Uploaded: { files: Schema.Array(AttachmentRefSchema) },
  RemovedFile: { artifactId: Schema.String },
  PickedAgent: { protocol: Schema.String },
  ToggledCopy: {},
  Submitted: {},
  Sent: { sessionId: Schema.NullOr(Schema.String), text: Schema.String },
  Failed: { why: Schema.String },
});

export const ComposerEvents = UiSchema.TaggedEnum({
  /** Whether the message goes into a copy, and which. */
  CopyChanged: { copy: Copy },
  /** Something was written that is not sent, or no longer. */
  DraftChanged: { isBlank: Schema.Boolean },
  Sent: { sessionId: Schema.NullOr(Schema.String) },
});

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/70";
const CONTROL = `inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground ${FOCUS}`;
const LINE = "flex items-start gap-2 border-b border-foreground/[0.06] px-4 py-2.5 text-sm leading-snug text-muted-foreground";

const AGENTS = AGENT_PROTOCOLS.map((protocol) => ({ value: protocol, label: infoForProtocol(protocol)?.displayName ?? protocol }));
const decodeProtocol = Schema.decodeUnknownOption(AgentProtocolSchema);

/** The agent that a person picked instead of the conversation's own, which counts for a copy and for a conversation that begins. */
const pickedFor = ({ sessionId, copy }: { readonly sessionId: string | null; readonly copy: Draft["copy"] }, { protocol }: Pick<Draft, "protocol">) =>
  sessionId !== null && copy === null ? null : protocol;

export const ConversationComposer = Html.component({
  name: "ConversationComposer",
  props: Schema.Struct({
    runId: Schema.String,
    stageId: Schema.String,
    /** The conversation that it goes on with. Null when the step has none yet: the message begins one. */
    sessionId: Schema.NullOr(Schema.String),
    /** How the conversation's own agent is spoken to. */
    protocol: Schema.String,
    /** A worker has the run, and nothing can be sent until it lets go of it. */
    isRunning: Schema.Boolean,
    copy: Copy,
    contextUse: Schema.NullOr(ContextUseSchema),
  }),
  model: Schema.Struct({
    draft: Schema.Struct({ text: DraftSchema.fields.text, files: DraftSchema.fields.files, protocol: DraftSchema.fields.protocol }),
    doing: untilAnswered(Schema.NullOr(Schema.Literals(["uploading", "sending"])), null),
    problem: Schema.NullOr(Schema.String),
    isOver: Schema.Boolean,
    byTouch: Schema.Boolean,
  }),
  message: Message,
  events: ComposerEvents,
}).make({
  init: () => {
    const { text, files, protocol } = emptyDraft;
    return { draft: { text, files, protocol }, doing: null, problem: null, isOver: false, byTouch: false };
  },
  update: ($, message) => {
    const { draft, doing } = $.model;
    const { runId, stageId, sessionId, isRunning, copy } = $.props;
    const write = (change: Partial<typeof draft>) => {
      const next = { ...draft, ...change };
      const step = $.evolve({ draft: next, problem: null });
      return isBlank(next) === isBlank(draft) ? step : step.emit(ComposerEvents.DraftChanged({ isBlank: isBlank(next) }));
    };
    const failed = (why: string) => Message.Failed({ why });

    return Message.match(message, {
      Typed: ({ text }) => write({ text }),
      Touched: () => $.evolve({ byTouch: true }),
      DraggedOver: ({ over }) => $.evolve({ isOver: over }),
      PickedFiles: ({ files }) =>
        files.length === 0 || doing !== null
          ? $.evolve({ isOver: false })
          : $.evolve({ isOver: false, doing: "uploading", problem: null }).run(
              UploadAttachmentsCommand.make({ runId, files }).pipe(answeredBy(failed)((uploaded) => Message.Uploaded({ files: uploaded }))),
            ),
      Uploaded: ({ files }) => write({ files: [...draft.files, ...files] }).evolve({ doing: null }),
      RemovedFile: ({ artifactId }) => write({ files: draft.files.filter((file) => file.artifactId !== artifactId) }),
      PickedAgent: ({ protocol }) => {
        const picked = Option.getOrNull(decodeProtocol(protocol));
        const isOwn = picked === $.props.protocol;
        const step = $.evolve({ draft: { ...draft, protocol: isOwn ? null : picked } });
        // A conversation stays with its agent, so another one answers in a copy.
        return isOwn || sessionId === null || copy !== null ? step : step.emit(ComposerEvents.CopyChanged({ copy: { sessionId, after: null } }));
      },
      ToggledCopy: () => {
        if (sessionId === null) return $.model;
        return $.evolve({ draft: { ...draft, protocol: null } }).emit(ComposerEvents.CopyChanged({ copy: copy === null ? { sessionId, after: null } : null }));
      },
      Submitted: () => {
        if (doing !== null || isRunning || isBlank(draft)) return $.model;
        return $.evolve({ doing: "sending", problem: null }).run(
          ResumeRunCommand.make(messageOf({ ...draft, copy, protocol: pickedFor($.props, draft) }, { runId, stageId, sessionId })).pipe(answeredBy(failed)((answer) => Message.Sent({ sessionId: answer.sessionId ?? sessionId, text: draft.text }))),
        );
      },
      Sent: (sent) => {
        // The next message may have been begun since, behind this one or in its place.
        const text = draft.text.startsWith(sent.text) ? draft.text.slice(sent.text.length).trimStart() : draft.text;
        const next = { text, files: [], protocol: null };
        return $.send(
          ToastProvider,
          toast.success({ id: `turn-${sent.sessionId ?? "new"}`, title: copy === null ? "Sent to the agent. The run carries on from there." : "Sent into a copy. The run carries on from there." }),
        )
          .evolve({ draft: next, doing: null, problem: null })
          .emit(ComposerEvents.DraftChanged({ isBlank: isBlank(next) }), ComposerEvents.Sent({ sessionId: sent.sessionId }));
      },
      Failed: ({ why }) => $.evolve({ doing: null, problem: why }),
    });
  },
  view: (h, { draft, doing, problem, isOver, byTouch }) => {
    const { sessionId, isRunning, copy, contextUse } = h.props;
    const protocol = pickedFor(h.props, draft) ?? h.props.protocol;
    const holdsBack =
      doing === "sending" ? "Sending" : doing === "uploading" ? "Wait until the files are uploaded" : isRunning ? "The run is at work" : isBlank(draft) ? "Write a message first" : null;

    return h.div
      .class("mx-auto w-full max-w-[46rem]")
      .attr("data-composer", "")
      .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
      .on("dragenter", () => Message.DraggedOver({ over: true }))
      .on("dragleave", () => Message.DraggedOver({ over: false }))
      .on("drop", ({ files }) => Message.PickedFiles({ files }))
      .children(
        h.div.class("relative overflow-hidden rounded-2xl border border-foreground/10 bg-card transition-colors focus-within:border-foreground/20").children(
          isOver
            ? h.div
                .class("pointer-events-none absolute inset-1.5 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-primary/60 bg-card/95 text-sm font-medium")
                .children("Drop images or videos to attach them")
            : null,

          problem === null ? null : h.p.class("border-b border-foreground/[0.06] px-4 py-2.5 text-sm leading-snug text-destructive").attr("role", "alert").children(problem),

          isRunning
            ? h.p.class(LINE).children(Icon(h, InfoIcon, { class: "mt-px size-4 shrink-0" }), "The run is at work. A message can be sent once it waits for something or has ended.")
            : null,

          copy === null
            ? null
            : h.div.class(LINE).children(
                Icon(h, GitBranchIcon, { class: "mt-px size-4 shrink-0" }),
                h.p.class("min-w-0 flex-1").children(
                  copy.after === null
                    ? "This goes into a copy of the conversation. The original stays as it is."
                    : `This goes into a copy with everything up to the answer of ${fmtDateTime(copy.after.at)}. The original stays as it is.`,
                ),
                Button(h, { variant: "ghost", size: "icon-xs", class: "-my-0.5 -mr-1.5 text-muted-foreground" })
                  .attrs({ "aria-label": "Do not make a copy", title: "Do not make a copy" })
                  .on("click", () => Message.ToggledCopy())
                  .children(Icon(h, XIcon)),
              ),

          draft.files.length === 0
            ? null
            : h.ul.class("flex flex-wrap gap-2 px-3.5 pt-3.5").attr("aria-label", "Attached").children(
                draft.files.map(({ artifactId, mimeType, mediaUrl, filename, bytes }) =>
                  h.li.key(artifactId).class("relative").attr("title", `${filename}, ${fmtBytes(bytes)}`).children(
                    mimeType.startsWith("image/")
                      ? h.img.attrs({ src: mediaUrl, alt: filename }).class("size-16 rounded-xl object-cover ring-1 ring-foreground/12 ring-inset")
                      : h.div
                          .class("flex h-16 w-32 flex-col items-center justify-center gap-1 rounded-xl bg-foreground/[0.06] px-2 text-xs text-muted-foreground ring-1 ring-foreground/12 ring-inset")
                          .children(Icon(h, mimeType.startsWith("video/") ? VideoIcon : FileIcon, { class: "size-4" }), h.span.class("w-full truncate text-center").children(filename)),
                    h.button
                      .attrs({ type: "button", "aria-label": `Remove ${filename}` })
                      .class(cn("absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full border border-border bg-popover text-foreground/80 hover:bg-accent hover:text-foreground", FOCUS))
                      .on("click", () => Message.RemovedFile({ artifactId }))
                      .children(Icon(h, XIcon, { class: "size-3" })),
                  ),
                ),
              ),

          Textarea(h, {
            class: "max-h-60 min-h-[4.5rem] resize-none rounded-none border-0 bg-transparent px-4 pt-3.5 pb-1 leading-relaxed focus-visible:ring-0 dark:bg-transparent",
            props: { value: draft.text },
            onUpdate: ({ value }) => Message.Typed({ text: value }),
          })
            .attrs({ "aria-label": "Message to the agent", placeholder: "Write to the agent" })
            .on("pointerdown", ({ pointerType }) => (pointerType === "touch" && !byTouch ? Message.Touched() : undefined))
            .on("keydown", ({ key, shift, composing }) => (key === "Enter" && !shift && !composing && !byTouch && holdsBack === null ? Message.Submitted() : undefined), { preventDefault: true }),

          h.div.class("flex items-center gap-0.5 px-2 pb-2").children(
            h.label
              .class(cn(CONTROL, "has-focus-visible:ring-2 has-focus-visible:ring-ring/70"))
              .attr("title", "Attach images or videos")
              .children(
                Icon(h, doing === "uploading" ? Loader2Icon : PaperclipIcon, { class: cn("size-4", doing === "uploading" && "animate-spin") }),
                h.input
                  .attrs({ type: "file", accept: [...ATTACHMENT_ENDINGS.keys()].join(","), multiple: "", "aria-label": "Attach images or videos" })
                  .value("")
                  .class("sr-only")
                  .on("change", ({ files }) => Message.PickedFiles({ files })),
              ),
            h.div.class("relative flex min-w-0 items-center").attr("title", "Who answers").children(
              ProviderLogo(h, { protocol }, { class: "pointer-events-none absolute left-2 z-10" }),
              NativeSelect(h, {
                class: "h-8 w-auto max-w-[min(11rem,100%)] [field-sizing:content] border-transparent bg-transparent pr-7 pl-8 text-foreground/80 hover:bg-accent dark:bg-transparent dark:hover:bg-accent",
                value: protocol,
                onChange: ({ value }) => Message.PickedAgent({ protocol: value }),
              })
                .attr("aria-label", "Who answers")
                .children(nativeSelectOptions(h, AGENTS)),
            ),
            sessionId === null
              ? null
              : h.button
                  .attrs({ type: "button", "aria-pressed": copy === null ? "false" : "true", title: "Leave this conversation as it is and go on in a copy" })
                  .class(cn(CONTROL, copy !== null && "bg-accent text-foreground"))
                  .on("click", () => Message.ToggledCopy())
                  .children(Icon(h, GitBranchIcon, { class: "size-4" }), h.span.class("max-sm:sr-only").children("In a copy")),
            h.div.class("ms-auto flex shrink-0 items-center gap-3 ps-2 max-sm:ps-1").children(
              // A phone has no room for it beside the longer names of agents.
              sessionId === null ? null : ContextMeter(h, contextUse, { class: contextUse === null ? "max-sm:hidden" : "max-sm:flex-col-reverse max-sm:gap-0.5" }),
              Button(h, { size: "icon", class: "rounded-full disabled:bg-foreground/12 disabled:text-muted-foreground disabled:opacity-100", props: { disabled: holdsBack !== null } })
                .attrs({ "aria-label": holdsBack === null || doing === null ? "Send" : holdsBack, title: holdsBack ?? "Send" })
                .on("click", () => Message.Submitted())
                .children(Icon(h, doing === "sending" ? Loader2Icon : ArrowUpIcon, { class: cn("size-4", doing === "sending" && "animate-spin") })),
            ),
          ),
        ),
      );
  },
});

/** In place of the composer, once nobody answers any more: why that is, and a link to where somebody does. */
export const ClosedConversation = <Msg>(
  h: Html.H<Msg>,
  { why, elsewhere, contextUse }: { readonly why: string; readonly elsewhere: View.Input<Msg>; readonly contextUse: typeof ContextUseSchema.Type | null },
) =>
  h.div
    .class("mx-auto flex min-h-12 w-full max-w-[46rem] items-center gap-4 rounded-2xl border border-foreground/10 bg-card py-2.5 pr-4 pl-5 text-sm leading-snug text-muted-foreground")
    .children(h.p.class("min-w-0 flex-1").children(why), elsewhere, contextUse === null ? null : ContextMeter(h, contextUse));
