import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { CopyableId } from "@wb/components/shared/copyable-id";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import {
  AttachmentRefSchema,
  type AgentMessageRow,
  type AgentStreamItemRow,
  type ApprovalRow,
  type SessionRow,
} from "@wb/domain/types";
import { fmtBytes, fmtShortTime, parseJsonSafe } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BotIcon, CopyIcon, GitBranchIcon, XIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";
import { T3Composer } from "./t3-composer";
import { computeContextUsage, T3ContextBar } from "./t3-context-bar";
import {
  isWorkLogItem,
  T3PendingApprovalCard,
  T3SystemDivider,
  T3WorkGroupBlock,
} from "./t3-work-log";

export const AgentDrawerStateSchema = Schema.Struct({
  open: Schema.Boolean,
  runId: Schema.String,
  stageId: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  protocol: Schema.String,
  /** The operator picked a protocol; otherwise the drawer follows the active session's. */
  protocolChosen: Schema.Boolean,
  prompt: Schema.String,
  forkFromTurn: Schema.NullOr(Schema.Number),
  attachments: Schema.Array(AttachmentRefSchema),
  expandedGroupIds: Schema.Array(Schema.String),
  expandedItemIds: Schema.Array(Schema.String),
  uploading: Schema.Boolean,
  compacting: Schema.Boolean,
  submitting: Schema.Boolean,
  dragActive: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
export type AgentDrawerState = typeof AgentDrawerStateSchema.Type;

export const initialAgentDrawerState: AgentDrawerState = {
  open: false,
  runId: "",
  stageId: "",
  sessionId: null,
  protocol: "claude-agent-rpc",
  protocolChosen: false,
  prompt: "",
  forkFromTurn: null,
  attachments: [],
  expandedGroupIds: [],
  expandedItemIds: [],
  uploading: false,
  compacting: false,
  submitting: false,
  dragActive: false,
  error: null,
};

type TimelineEntry =
  | { readonly kind: "message"; readonly ts: string; readonly msg: AgentMessageRow }
  | { readonly kind: "work_group"; readonly ts: string; readonly id: string; readonly items: ReadonlyArray<AgentStreamItemRow> }
  | { readonly kind: "stream_message"; readonly ts: string; readonly item: AgentStreamItemRow }
  | { readonly kind: "compaction"; readonly ts: string; readonly item: AgentStreamItemRow };

const buildT3Timeline = (
  messages: ReadonlyArray<AgentMessageRow>,
  streamItems: ReadonlyArray<AgentStreamItemRow>,
): ReadonlyArray<TimelineEntry> => {
  type Raw =
    | { readonly kind: "message"; readonly ts: string; readonly msg: AgentMessageRow }
    | { readonly kind: "stream"; readonly ts: string; readonly item: AgentStreamItemRow };

  const assistantMsgTexts = new Set(
    messages.filter((m) => m.role === "assistant").map((m) => m.content_text.trim()),
  );
  const combined: Array<Raw> = [
    ...messages.map((msg) => ({ kind: "message" as const, ts: msg.created_at, msg })),
    ...streamItems
      .filter((it) => {
        if (it.item_type === "token_usage" || it.item_type === "approval_request") return false;
        if (
          it.item_type === "message_delta" &&
          it.status !== "inProgress" &&
          assistantMsgTexts.has(it.detail_text.trim())
        ) {
          return false;
        }
        return true;
      })
      .map((item) => ({ kind: "stream" as const, ts: item.created_at, item })),
  ].sort((a, b) => a.ts.localeCompare(b.ts));

  const out: Array<TimelineEntry> = [];
  let workBuf: Array<AgentStreamItemRow> = [];
  const flushWork = () => {
    const [first] = workBuf;
    if (!first) return;
    out.push({
      kind: "work_group",
      ts: first.created_at,
      id: `wg_${first.id}`,
      items: workBuf,
    });
    workBuf = [];
  };

  for (const row of combined) {
    if (row.kind === "stream" && isWorkLogItem(row.item)) {
      workBuf.push(row.item);
      continue;
    }
    flushWork();
    if (row.kind === "message") {
      out.push({ kind: "message", ts: row.ts, msg: row.msg });
    } else if (row.item.item_type === "context_compaction") {
      out.push({ kind: "compaction", ts: row.ts, item: row.item });
    } else if (row.item.item_type === "message_delta") {
      out.push({ kind: "stream_message", ts: row.ts, item: row.item });
    }
  }
  flushWork();
  return out;
};

export const AgentSessionDrawer = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly state: AgentDrawerState;
    readonly sessions: ReadonlyArray<SessionRow>;
    readonly messages: ReadonlyArray<AgentMessageRow>;
    readonly streamItems: ReadonlyArray<AgentStreamItemRow>;
    readonly pendingApprovals: ReadonlyArray<ApprovalRow>;
    /** No agent will answer any more: the run cannot be carried on. */
    readonly readOnly: boolean;
    readonly onClose: Msg;
    readonly onSelectSession: (sessionId: string) => Msg;
    readonly onProtocolChange: (protocol: string) => Msg;
    readonly onCompact: Msg;
    readonly onToggleWorkGroup: (groupId: string) => Msg;
    readonly onToggleWorkItem: (itemId: string) => Msg;
    readonly onResolveApproval: (approvalId: string, decision: "approve" | "reject" | "rewind") => Msg;
    readonly onPromptInput: (val: string) => Msg;
    readonly onPickFiles: (files: ReadonlyArray<File>) => Msg;
    readonly onRemoveAttachment: (artifactId: string) => Msg;
    readonly onSetDragActive: (active: boolean) => Msg;
    readonly onSelectForkTurn: (turnIndex: number | null) => Msg;
    readonly onSubmit: (mode: "resume" | "fork") => Msg;
  },
) => {
  if (!opts.state.open) return null;

  const activeSession =
    opts.sessions.find((s) => s.session_id === opts.state.sessionId) ??
    opts.sessions.find((s) => s.stage_id === opts.state.stageId) ??
    opts.sessions[0] ??
    null;

  const stageMessages = activeSession
    ? opts.messages.filter((m) => m.session_id === activeSession.session_id || m.stage_id === opts.state.stageId)
    : opts.messages.filter((m) => m.stage_id === opts.state.stageId);

  const stageStream = activeSession
    ? opts.streamItems.filter((it) => it.session_id === activeSession.session_id || it.stage_id === opts.state.stageId)
    : opts.streamItems.filter((it) => it.stage_id === opts.state.stageId);

  const hasStageActivity = stageMessages.length > 0 || stageStream.length > 0;
  const filteredMessages = hasStageActivity ? stageMessages : opts.messages;
  const filteredStream = hasStageActivity ? stageStream : opts.streamItems;

  const timeline = buildT3Timeline(filteredMessages, filteredStream);
  const usage = computeContextUsage(filteredStream, filteredMessages.length);
  const activeProtocol = activeSession?.protocol ?? opts.state.protocol;

  return h.div
    .class("fixed inset-0 z-50 flex justify-end")
    .attrs({ "data-agent-drawer": "true" })
    .children(
      h.div.class("fixed inset-0 bg-black/60 backdrop-blur-xs").on("click", () => opts.onClose),
      h.aside.class("relative z-10 w-full sm:max-w-xl lg:max-w-2xl h-full bg-[#09090b] border-l border-border flex flex-col shadow-2xl").children(
        // Header: Canonical <-> Native Session Mapping + Branch Selector
        h.div.class("px-4 py-3 border-b border-border/70 space-y-2 shrink-0 bg-zinc-950/90").children(
          h.div.class("flex items-center justify-between gap-2").children(
            h.div.class("flex items-center gap-2 min-w-0").children(
              Icon(h, BotIcon, { class: "size-4 text-sky-400 shrink-0" }),
              h.h2.class("text-sm font-semibold truncate").children(opts.state.stageId ? `Agent Thread · ${opts.state.stageId}` : "Agent Thread"),
              activeSession ? StatusBadge(h, activeSession.status) : null,
            ),
            Button(h, { variant: "ghost", size: "icon-sm" })
              .attr("aria-label", "Close agent drawer")
              .on("click", () => opts.onClose)
              .children(Icon(h, XIcon, { class: "size-4" })),
          ),
          h.div.class("flex flex-wrap items-center gap-1.5").children(
            CopyableId(h, opts.state.runId, { label: "Run" }),
            activeSession
              ? CopyableId(h, activeSession.session_id, { label: "Session" })
              : Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children("New session on send"),
            activeSession?.native_session_id
              ? CopyableId(h, activeSession.native_session_id, { label: activeSession.protocol })
              : null,
            activeSession?.parent_session_id
              ? Badge(h, {
                  variant: "secondary",
                  class: "font-mono text-[10px] bg-violet-500/15 text-violet-300 border-violet-500/30",
                }).children(
                  `forked from ${activeSession.parent_session_id}${activeSession.forked_from_turn !== null ? ` @ t${activeSession.forked_from_turn}` : ""}`,
                )
              : null,
          ),
          opts.sessions.length > 1
            ? h.div.class("flex flex-wrap items-center gap-1.5 pt-0.5").children(
                h.span.class("text-[10px] uppercase tracking-wider text-muted-foreground").children("Branches:"),
                opts.sessions.map((s) =>
                  Button(h, {
                    variant: activeSession?.session_id === s.session_id ? "default" : "outline",
                    size: "xs",
                    class: "font-mono text-[10px] h-6",
                  })
                    .key(s.session_id)
                    .on("click", () => opts.onSelectSession(s.session_id))
                    .children(s.session_id),
                ),
              )
            : null,
        ),

        // T3 Context Window & Live Streaming Bar + Compact Context Action
        T3ContextBar(h, {
          usage,
          protocol: activeProtocol,
          compacting: opts.state.compacting,
          onCompact: opts.onCompact,
        }),

        // T3-Style Unified Timeline (Messages + Grouped WorkLog + Streaming Deltas + Compaction Dividers + Approvals)
        h.div.class("flex-1 overflow-y-auto px-4 py-3 space-y-2.5").children(
          timeline.length === 0 && opts.pendingApprovals.length === 0
            ? h.div.class("rounded-xl border border-dashed border-border/70 p-6 text-center space-y-1.5 my-4").children(
                h.div.class("text-sm font-medium text-foreground").children("Nothing said yet"),
                h.div.class("text-xs text-muted-foreground").children(
                  "What the agent says and does appears here as it happens.",
                ),
              )
            : null,

          timeline.map((entry) => {
            if (entry.kind === "work_group") {
              return T3WorkGroupBlock(h, {
                groupId: entry.id,
                items: entry.items,
                groupExpanded: opts.state.expandedGroupIds.includes(entry.id) || entry.items.some((i) => i.status === "inProgress"),
                expandedItemIds: opts.state.expandedItemIds,
                onToggleGroup: opts.onToggleWorkGroup(entry.id),
                onToggleItem: opts.onToggleWorkItem,
              });
            }
            if (entry.kind === "compaction") {
              return T3SystemDivider(h, {
                id: entry.item.id,
                label: entry.item.title || "Context compacted",
                detail: entry.item.detail_text,
              });
            }
            if (entry.kind === "stream_message") {
              const live = entry.item.status === "inProgress";
              return h.div
                .key(entry.item.id)
                .class("rounded-xl border border-border/60 bg-zinc-900/50 p-3 space-y-1.5 text-xs")
                .children(
                  h.div.class("flex items-center justify-between text-[10px] font-mono text-muted-foreground").children(
                    h.span.children(`${entry.item.protocol} · assistant`),
                    h.span.class(live ? "text-sky-400" : "").children(live ? "streaming..." : fmtShortTime(entry.item.updated_at)),
                  ),
                  h.div.class("whitespace-pre-wrap leading-relaxed text-foreground").children(
                    entry.item.detail_text,
                    live ? h.span.class("inline-block w-1.5 h-3.5 ml-0.5 align-middle bg-sky-400 animate-pulse") : null,
                  ),
                );
            }

            const msg = entry.msg;
            const atts = parseJsonSafe(Schema.Array(AttachmentRefSchema), msg.attachments_json, []);
            const isUser = msg.role === "user";
            return h.div
              .key(msg.id)
              .class(
                cn(
                  "rounded-xl border p-3 space-y-2 text-xs",
                  isUser ? "border-sky-500/30 bg-sky-950/20 ml-6" : "border-border/60 bg-zinc-900/50 mr-2",
                ),
              )
              .children(
                h.div.class("flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground").children(
                  h.div.class("flex items-center gap-1.5 font-mono").children(
                    Badge(h, { variant: isUser ? "default" : "secondary", class: "text-[10px]" }).children(msg.role),
                    h.span.children(`t${msg.turn_index}`),
                    msg.mode !== "normal"
                      ? Badge(h, { variant: "outline", class: "text-[10px]" }).children(msg.mode)
                      : null,
                  ),
                  h.div.class("flex items-center gap-1").children(
                    h.span.class("font-mono text-[10px] mr-1").children(fmtShortTime(msg.created_at)),
                    Button(h, { variant: "ghost", size: "icon-xs" })
                      .attr("title", "Copy message")
                      .on("click", () => {
                        if (typeof navigator !== "undefined" && navigator.clipboard) {
                          void navigator.clipboard.writeText(msg.content_text);
                        }
                        return undefined;
                      })
                      .children(Icon(h, CopyIcon, { class: "size-3" })),
                    opts.readOnly
                      ? null
                      : Button(h, {
                          variant: opts.state.forkFromTurn === msg.turn_index ? "default" : "ghost",
                          size: "xs",
                          class: "h-5 px-1.5 text-[10px]",
                        })
                          .on("click", () =>
                            opts.onSelectForkTurn(opts.state.forkFromTurn === msg.turn_index ? null : msg.turn_index),
                          )
                          .children(Icon(h, GitBranchIcon, { class: "size-3" }), "Fork"),
                  ),
                ),
                msg.content_text
                  ? h.div.class("whitespace-pre-wrap leading-relaxed text-foreground").children(msg.content_text)
                  : null,
                atts.length > 0
                  ? h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1").children(
                      atts.map((att) =>
                        h.div.key(att.artifactId).class("rounded-lg border border-border/70 bg-black overflow-hidden").children(
                          att.mimeType.startsWith("video/")
                            ? h.video
                                .attrs({ src: att.mediaUrl, controls: "", playsinline: "", preload: "metadata" })
                                .class("w-full h-36 object-contain bg-black")
                            : h.img.attrs({ src: att.mediaUrl, alt: att.filename }).class("w-full h-36 object-cover bg-black"),
                          h.div.class("px-2 py-1 text-[10px] font-mono text-muted-foreground truncate").children(
                            `${att.filename} · ${fmtBytes(att.bytes)}`,
                          ),
                        ),
                      ),
                    )
                  : null,
              );
          }),

          // Inline T3 Pending Approval Cards right inside the Agent Drawer
          opts.pendingApprovals.map((app) =>
            T3PendingApprovalCard(h, {
              approval: app,
              busy: opts.state.submitting,
              onResolve: opts.onResolveApproval,
            }),
          ),
        ),

        // A finished run from before workflows were code has nobody left to answer
        opts.readOnly
          ? null
          : T3Composer(h, {
              prompt: opts.state.prompt,
              protocol: opts.state.protocolChosen ? opts.state.protocol : activeProtocol,
              forkFromTurn: opts.state.forkFromTurn,
              attachments: opts.state.attachments,
              uploading: opts.state.uploading,
              submitting: opts.state.submitting,
              dragActive: opts.state.dragActive,
              error: opts.state.error,
              onPromptInput: opts.onPromptInput,
              onProtocolChange: opts.onProtocolChange,
              onPickFiles: opts.onPickFiles,
              onRemoveAttachment: opts.onRemoveAttachment,
              onSetDragActive: opts.onSetDragActive,
              onClearForkTurn: opts.onSelectForkTurn(null),
              onSubmit: opts.onSubmit,
            }),
      ),
    );
};
