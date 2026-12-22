import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { JsonViewer } from "@wb/components/shared/json-viewer";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import type { AgentStreamItemRow, ApprovalRow } from "@wb/domain/types";
import { fmtDuration, parseJsonSafe } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  GlobeIcon,
  ImageIcon,
  LoaderIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  SparklesIcon,
  TerminalIcon,
  XIcon,
} from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

const TOOL_TYPES = new Set([
  "reasoning",
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "dynamic_tool_call",
  "collab_agent_tool_call",
  "web_search",
  "image_view",
]);

export const isWorkLogItem = (item: AgentStreamItemRow): boolean => TOOL_TYPES.has(item.item_type);

const iconForItem = (item: AgentStreamItemRow) => {
  if (item.status === "inProgress") return { icon: LoaderIcon, cls: "size-3.5 text-sky-400 animate-spin" };
  if (item.status === "failed" || item.status === "declined") return { icon: AlertCircleIcon, cls: "size-3.5 text-rose-400" };
  switch (item.item_type) {
    case "reasoning":
      return { icon: SparklesIcon, cls: "size-3.5 text-violet-400" };
    case "command_execution":
      return { icon: TerminalIcon, cls: "size-3.5 text-emerald-400" };
    case "file_change":
      return { icon: FileTextIcon, cls: "size-3.5 text-sky-400" };
    case "web_search":
      return { icon: GlobeIcon, cls: "size-3.5 text-amber-300" };
    case "image_view":
      return { icon: ImageIcon, cls: "size-3.5 text-emerald-300" };
    default:
      return { icon: CheckIcon, cls: "size-3.5 text-emerald-400" };
  }
};

const labelPrefixForType = (t: string): string => {
  switch (t) {
    case "reasoning": return "Thought";
    case "command_execution": return "Ran";
    case "file_change": return "Edited";
    case "mcp_tool_call": return "MCP";
    case "web_search": return "Searched";
    case "image_view": return "Inspected";
    case "collab_agent_tool_call": return "Subagent";
    default: return "Tool";
  }
};

const WorkLogPayloadSchema = Schema.Struct({
  exitCode: Schema.optionalKey(Schema.Number),
  added: Schema.optionalKey(Schema.Number),
  removed: Schema.optionalKey(Schema.Number),
  diff: Schema.optionalKey(Schema.String),
  command: Schema.optionalKey(Schema.String),
});

export const T3WorkLogEntry = <Msg>(
  h: Html.H<Msg>,
  item: AgentStreamItemRow,
  expanded: boolean,
  onToggle: Msg,
) => {
  const { icon, cls } = iconForItem(item);
  const meta = parseJsonSafe(WorkLogPayloadSchema, item.payload_json, {});

  return h.div.key(item.id).class("min-w-0 rounded-md transition-colors").children(
    h.button
      .attr("type", "button")
      .class("w-full flex items-center justify-between gap-2 px-1.5 py-1 rounded-md text-left hover:bg-zinc-900/70 transition-colors text-xs")
      .on("click", () => onToggle)
      .children(
        h.div.class("flex items-center gap-2 min-w-0 flex-1").children(
          Icon(h, icon, { class: cn(cls, "shrink-0") }),
          h.span.class("text-muted-foreground shrink-0").children(labelPrefixForType(item.item_type)),
          h.span.class("font-mono text-foreground/90 truncate").children(item.title || item.stage_id),
          item.item_type === "file_change" && (meta.added !== undefined || meta.removed !== undefined)
            ? h.span.class("font-mono text-[10px] shrink-0 flex items-center gap-1").children(
                h.span.class("text-emerald-400").children(`+${meta.added ?? 0}`),
                h.span.class("text-rose-400").children(`-${meta.removed ?? 0}`),
              )
            : null,
          item.item_type === "command_execution" && meta.exitCode !== undefined
            ? Badge(h, {
                variant: meta.exitCode === 0 ? "outline" : "destructive",
                class: "font-mono text-[9px] h-4 px-1",
              }).children(`exit ${meta.exitCode}`)
            : null,
        ),
        h.div.class("flex items-center gap-1.5 shrink-0 text-[10px] font-mono text-muted-foreground").children(
          item.duration_ms !== null ? h.span.children(fmtDuration(item.duration_ms)) : null,
          Icon(h, expanded ? ChevronDownIcon : ChevronRightIcon, { class: "size-3 opacity-60" }),
        ),
      ),
    expanded
      ? h.div.class("ml-5 mt-1 mb-2 space-y-1.5").children(
          item.item_type === "command_execution"
            ? h.div.class("rounded-lg border border-border/70 bg-black/80 p-2.5 font-mono text-[11px] space-y-1.5").children(
                meta.command
                  ? h.div.class("text-emerald-300").children(`$ ${meta.command}`)
                  : null,
                item.detail_text
                  ? h.pre.class("text-zinc-300 whitespace-pre-wrap break-all max-h-48 overflow-y-auto").children(item.detail_text)
                  : null,
              )
            : item.item_type === "reasoning"
              ? h.div.class("rounded-lg border border-violet-500/20 bg-violet-950/15 px-3 py-2 text-xs text-zinc-300 italic whitespace-pre-wrap leading-relaxed").children(
                  item.detail_text || "Reasoning trace complete.",
                )
              : item.item_type === "file_change" && meta.diff
                ? h.pre.class("rounded-lg border border-border/70 bg-black/80 p-2.5 font-mono text-[11px] text-zinc-300 overflow-x-auto max-h-48 whitespace-pre").children(
                    meta.diff,
                  )
                : h.div.class("space-y-1.5").children(
                    item.detail_text
                      ? h.div.class("rounded-lg border border-border/60 bg-zinc-900/60 px-2.5 py-1.5 text-xs text-zinc-200 whitespace-pre-wrap").children(
                          item.detail_text,
                        )
                      : null,
                    item.payload_json && item.payload_json !== "{}"
                      ? JsonViewer(h, `${item.item_type} payload`, item.payload_json)
                      : null,
                  ),
        )
      : null,
  );
};

export const T3WorkGroupBlock = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly groupId: string;
    readonly items: ReadonlyArray<AgentStreamItemRow>;
    readonly groupExpanded: boolean;
    readonly expandedItemIds: ReadonlyArray<string>;
    readonly onToggleGroup: Msg;
    readonly onToggleItem: (itemId: string) => Msg;
  },
) => {
  const inProgress = opts.items.some((i) => i.status === "inProgress");
  const failed = opts.items.some((i) => i.status === "failed");
  const totalMs = opts.items.reduce((acc, i) => acc + (i.duration_ms ?? 0), 0);

  const [single] = opts.items;
  if (single && opts.items.length === 1) {
    return h.div.key(opts.groupId).class("py-0.5").children(
      T3WorkLogEntry(h, single, opts.expandedItemIds.includes(single.id), opts.onToggleItem(single.id)),
    );
  }

  return h.div
    .key(opts.groupId)
    .class("rounded-xl border border-border/50 bg-zinc-900/35 px-2.5 py-1.5 space-y-1")
    .attrs({ "data-t3-work-group": "true" })
    .children(
      h.button
        .attr("type", "button")
        .class("w-full flex items-center justify-between gap-2 py-0.5 text-xs text-muted-foreground hover:text-foreground transition-colors")
        .on("click", () => opts.onToggleGroup)
        .children(
          h.span.class("flex items-center gap-2").children(
            Icon(
              h,
              inProgress ? LoaderIcon : failed ? AlertCircleIcon : CheckIcon,
              {
                class: cn(
                  "size-3.5",
                  inProgress ? "text-sky-400 animate-spin" : failed ? "text-rose-400" : "text-emerald-400",
                ),
              },
            ),
            h.span.class("font-medium text-foreground/85").children(
              `${opts.items.length} protocol steps`,
            ),
            totalMs > 0 ? h.span.class("font-mono text-[10px]").children(`· ${fmtDuration(totalMs)}`) : null,
          ),
          Icon(h, opts.groupExpanded ? ChevronDownIcon : ChevronRightIcon, { class: "size-3.5 opacity-60" }),
        ),
      opts.groupExpanded
        ? h.div.class("pl-3 border-l border-border/60 space-y-0.5 pt-1").children(
            opts.items.map((it) =>
              T3WorkLogEntry(h, it, opts.expandedItemIds.includes(it.id), opts.onToggleItem(it.id)),
            ),
          )
        : null,
    );
};

export const T3SystemDivider = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly id: string; readonly label: string; readonly detail?: string },
) =>
  h.div
    .key(opts.id)
    .class("py-2 flex items-center gap-2.5 text-[11px] text-muted-foreground")
    .attrs({ "data-t3-compaction-divider": "true" })
    .children(
      h.div.class("h-px flex-1 bg-border/70"),
      h.span.class("inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-950/20 px-2.5 py-0.5 text-amber-200/90 font-mono text-[10px]").children(
        Icon(h, SparklesIcon, { class: "size-3 text-amber-300" }),
        h.span.children(opts.label),
        opts.detail ? h.span.class("opacity-75").children(`· ${opts.detail}`) : null,
      ),
      h.div.class("h-px flex-1 bg-border/70"),
    );

export const T3PendingApprovalCard = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly approval: ApprovalRow;
    readonly busy: boolean;
    readonly onResolve: (approvalId: string, decision: "approve" | "reject" | "rewind") => Msg;
  },
) =>
  h.div
    .key(opts.approval.id)
    .attrs({ "data-v2-item-type": "approval_request" })
    .class("rounded-xl border border-amber-500/35 bg-amber-950/15 p-3 space-y-2.5 text-xs")
    .children(
      h.div.class("flex items-center justify-between gap-2").children(
        h.div.class("flex items-center gap-2").children(
          Icon(h, ShieldAlertIcon, { class: "size-4 text-amber-400 shrink-0" }),
          h.span.class("font-medium text-foreground").children(`Approval required · ${opts.approval.gate_id}`),
        ),
        Badge(h, { variant: "outline", class: "font-mono text-[10px] border-amber-500/40 text-amber-200" }).children(
          opts.approval.mode,
        ),
      ),
      opts.approval.note
        ? h.div.class("rounded-lg border border-border/70 bg-zinc-950/80 px-2.5 py-2 text-muted-foreground").children(
            opts.approval.note,
          )
        : null,
      h.div.class("flex flex-wrap items-center justify-end gap-2").children(
        Button(h, { variant: "destructive", size: "xs", props: { disabled: opts.busy } })
          .on("click", () => opts.onResolve(opts.approval.id, "reject"))
          .children(Icon(h, XIcon, { class: "size-3" }), "Reject"),
        Button(h, { variant: "outline", size: "xs", props: { disabled: opts.busy } })
          .on("click", () => opts.onResolve(opts.approval.id, "rewind"))
          .children(Icon(h, RotateCcwIcon, { class: "size-3" }), "Rewind"),
        Button(h, { size: "xs", class: "bg-emerald-600 hover:bg-emerald-500 text-white", props: { disabled: opts.busy } })
          .on("click", () => opts.onResolve(opts.approval.id, "approve"))
          .children(Icon(h, CheckIcon, { class: "size-3" }), "Approve"),
      ),
    );
