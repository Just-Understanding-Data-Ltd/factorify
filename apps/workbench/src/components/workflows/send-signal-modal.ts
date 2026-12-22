import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { FormModal } from "@wb/components/ui/form-modal";
import { Input } from "@wb/components/ui/input";
import { Textarea } from "@wb/components/ui/textarea";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import type { EntrySignals } from "@wb/domain/run-entries";
import type { WorkflowSignalRow } from "@wb/domain/types";
import { fmtShortTime, parseJsonSafe } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { SendIcon, WavesIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";

export const SignalModalStateSchema = Schema.Struct({
  open: Schema.Boolean,
  signalName: Schema.String,
  stageId: Schema.String,
  payloadJson: Schema.String,
  note: Schema.String,
  wakeRun: Schema.Boolean,
  sending: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
export type SignalModalState = typeof SignalModalStateSchema.Type;

export const initialSignalModalState: SignalModalState = {
  open: false,
  signalName: "human_approval",
  stageId: "",
  payloadJson: JSON.stringify({ decision: "approved", reviewer: "operator" }, null, 2),
  note: "",
  wakeRun: true,
  sending: false,
  error: null,
};

export interface SignalPreset {
  readonly id: string;
  readonly label: string;
  readonly signalName: string;
  readonly payloadJson: string;
  readonly wakeRun: boolean;
}

const rewindPayload = (rewindToStage: string): string =>
  JSON.stringify({ decision: "rewind", reviewer: "operator", rewindToStage }, null, 2);

export const SIGNAL_PRESETS: ReadonlyArray<SignalPreset> = [
  {
    id: "approve",
    label: "human_approval (approve)",
    signalName: "human_approval",
    payloadJson: JSON.stringify({ decision: "approved", reviewer: "operator" }, null, 2),
    wakeRun: true,
  },
  {
    id: "rewind",
    label: "human_approval (rewind)",
    signalName: "human_approval",
    payloadJson: rewindPayload("build"),
    wakeRun: true,
  },
  {
    id: "override",
    label: "override_params",
    signalName: "override_params",
    payloadJson: JSON.stringify({ temperature: 0.4 }, null, 2),
    wakeRun: false,
  },
  {
    id: "feedback",
    label: "inject_feedback",
    signalName: "inject_feedback",
    payloadJson: JSON.stringify({ feedback: "Tighten opening pacing under 2.5s" }, null, 2),
    wakeRun: false,
  },
  {
    id: "pause",
    label: "pause_after_stage",
    signalName: "pause_after_stage",
    payloadJson: JSON.stringify({ reason: "Operator inspection" }, null, 2),
    wakeRun: false,
  },
];

const APPROVE = SIGNAL_PRESETS.filter((preset) => preset.id === "approve");

/** What a typed workflow's run can be sent: each signal it waits for, and an approval when it waits for a review. */
export const entrySignalPresets = ({ awaited, awaitsReview }: EntrySignals): ReadonlyArray<SignalPreset> => [
  ...awaited.map((name) => ({ id: `signal:${name}`, label: name, signalName: name, payloadJson: "{}", wakeRun: true })),
  ...(awaitsReview ? APPROVE : []),
];

/** The draft to open the form with: the first signal the run waits for, unless something was typed already. */
export const signalDraftFor = (state: SignalModalState, signals: EntrySignals | undefined): SignalModalState => {
  const first = signals && signals.awaited.length > 0 ? entrySignalPresets(signals)[0] : undefined;
  const untouched =
    state.signalName === initialSignalModalState.signalName && state.payloadJson === initialSignalModalState.payloadJson;
  return first && untouched ? { ...state, signalName: first.signalName, payloadJson: first.payloadJson, wakeRun: first.wakeRun } : state;
};

const RewindPayloadSchema = Schema.Struct({ rewindToStage: Schema.optionalKey(Schema.String) });

const signalStatusTone = (status: WorkflowSignalRow["status"]): string =>
  status === "waiting"
    ? "bg-amber-500/15 text-amber-300 border-amber-500/35"
    : status === "delivered"
      ? "bg-sky-500/15 text-sky-300 border-sky-500/35"
      : status === "consumed"
        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
        : "bg-rose-500/15 text-rose-300 border-rose-500/35";

export const SendSignalModal = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly runId: string;
    readonly state: SignalModalState;
    readonly signals: ReadonlyArray<WorkflowSignalRow>;
    /** For a typed workflow's run: what it waits for, and where a review may send it back to. */
    readonly entrySignals?: EntrySignals | undefined;
    readonly onClose: Msg;
    readonly onSelectPreset: (signalName: string, payloadJson: string, wakeRun: boolean) => Msg;
    readonly onSignalNameInput: (value: string) => Msg;
    readonly onStageInput: (value: string) => Msg;
    readonly onPayloadInput: (value: string) => Msg;
    readonly onNoteInput: (value: string) => Msg;
    readonly onToggleWakeRun: Msg;
    readonly onSubmit: Msg;
  },
) => {
  if (!opts.state.open) return null;
  const { entrySignals } = opts;
  const presets = entrySignals ? entrySignalPresets(entrySignals) : SIGNAL_PRESETS;

  let jsonError: string | null = null;
  if (opts.state.payloadJson.trim().length > 0) {
    try {
      JSON.parse(opts.state.payloadJson);
    } catch {
      jsonError = "Payload must be valid JSON";
    }
  }

  return FormModal(h, {
    open: opts.state.open,
    title: "Send Workflow Signal",
    subtitle: `DurableDeferred · ${opts.runId}`,
    icon: WavesIcon,
    dataTestId: "data-signal-modal",
    maxWidthClass: "max-w-xl",
    onClose: opts.onClose,
    body: h.div.class("space-y-4").children(
          h.p.class("text-xs text-muted-foreground leading-relaxed").children(
            "Signals deliver durable JSON payloads to running or suspended workflows via effect/workflow DurableDeferred. Human approvals are a typed human_approval signal.",
          ),

          // Quick Presets
          h.div.class("space-y-1.5").children(
            h.div.class("text-[10px] uppercase tracking-wider text-muted-foreground font-medium").children(
              entrySignals ? (presets.length === 0 ? "This run waits for no signal" : "This run waits for") : "Signal Presets",
            ),
            h.div.class("flex flex-wrap gap-1.5").children(
              presets.map((preset) =>
                h.button
                  .key(preset.id)
                  .attr("type", "button")
                  .class(
                    cn(
                      "rounded-md border px-2 py-1 text-[11px] font-mono transition-colors",
                      opts.state.signalName === preset.signalName && opts.state.payloadJson === preset.payloadJson
                        ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                        : "border-border/70 bg-zinc-900/80 text-muted-foreground hover:text-foreground hover:border-border",
                    ),
                  )
                  .on("click", () => opts.onSelectPreset(preset.signalName, preset.payloadJson, preset.wakeRun))
                  .children(preset.label),
              ),
            ),
          ),

          // Inputs
          h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
            h.div.class("space-y-1").children(
              h.label.class("text-[11px] text-muted-foreground font-medium").children("Signal Name"),
              Input(h, {
                class: "h-8 font-mono text-xs bg-zinc-950",
                props: { value: opts.state.signalName },
                onUpdate: ({ value }) => opts.onSignalNameInput(value),
              }).attr("placeholder", "human_approval or custom_signal"),
            ),
            entrySignals
              ? entrySignals.awaitsReview
                ? h.div.class("space-y-1").children(
                    h.label.class("text-[11px] text-muted-foreground font-medium").children("Or rewind to"),
                    NativeSelect(h, {
                      size: "sm",
                      class: "w-full font-mono text-xs",
                      value: parseJsonSafe(RewindPayloadSchema, opts.state.payloadJson, {}).rewindToStage ?? "",
                      onChange: ({ value }) => opts.onSelectPreset("human_approval", rewindPayload(value), true),
                    })
                      .attr("aria-label", "Rewind to")
                      .children(
                        NativeSelectOption(h).attr("value", "").children("Pick a finished entry"),
                        entrySignals.rewindTo.map((name) => NativeSelectOption(h).key(name).attr("value", name).children(name)),
                      ),
                  )
                : null
              : h.div.class("space-y-1").children(
                  h.label.class("text-[11px] text-muted-foreground font-medium").children("Stage ID (optional)"),
                  Input(h, {
                    class: "h-8 font-mono text-xs bg-zinc-950",
                    props: { value: opts.state.stageId },
                    onUpdate: ({ value }) => opts.onStageInput(value),
                  }).attr("placeholder", "e.g. build, publish"),
                ),
          ),

          h.div.class("space-y-1").children(
            h.div.class("flex items-center justify-between").children(
              h.label.class("text-[11px] text-muted-foreground font-medium").children("JSON Payload"),
              jsonError ? h.span.class("text-[11px] text-rose-400").children(jsonError) : null,
            ),
            Textarea(h, {
              class: "min-h-[96px] font-mono text-xs bg-zinc-950",
              props: { value: opts.state.payloadJson },
              onUpdate: ({ value }) => opts.onPayloadInput(value),
            }).attr("placeholder", '{"decision": "approved", "reviewer": "operator"}'),
          ),

          h.div.class("space-y-1").children(
            h.label.class("text-[11px] text-muted-foreground font-medium").children("Operator Note (optional)"),
            Input(h, {
              class: "h-8 text-xs bg-zinc-950",
              props: { value: opts.state.note },
              onUpdate: ({ value }) => opts.onNoteInput(value),
            }).attr("placeholder", "Why this signal was sent..."),
          ),

          h.label.class("inline-flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none").children(
            h.input
              .attrs({ type: "checkbox" })
              .prop("checked", opts.state.wakeRun)
              .class("accent-sky-500 rounded")
              .on("change", () => opts.onToggleWakeRun),
            h.span.children("Wake workflow run if paused or waiting for review"),
          ),

          opts.state.error
            ? h.div.class("rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300").children(
                opts.state.error,
              )
            : null,

          h.div.class("flex items-center justify-end gap-2 pt-1").children(
            Button(h, { variant: "outline", size: "sm" })
              .on("click", () => opts.onClose)
              .children("Cancel"),
            Button(h, { size: "sm" })
              .disabled(opts.state.sending || opts.state.signalName.trim().length === 0 || jsonError !== null)
              .on("click", () => opts.onSubmit)
              .children(
                Icon(h, SendIcon, { class: "size-3.5" }),
                opts.state.sending ? "Delivering..." : "Deliver Signal",
              ),
          ),

          // Signal Log for this run
          h.div.class("border-t border-border/60 pt-3 space-y-2").children(
            h.div.class("flex items-center justify-between").children(
              h.span.class("text-[11px] uppercase tracking-wider text-muted-foreground font-medium").children(
                `Signals on this Run (${opts.signals.length})`,
              ),
            ),
            opts.signals.length === 0
              ? h.div.class("rounded-md border border-dashed border-border/60 px-3 py-3 text-center text-[11px] text-muted-foreground").children(
                  "No waiting or delivered signals recorded on this run yet.",
                )
              : h.div.class("space-y-1.5 max-h-48 overflow-y-auto pr-1").children(
                  opts.signals.map((sig) =>
                    h.div
                      .key(sig.id)
                      .class("rounded-md border border-border/60 bg-zinc-900/60 px-2.5 py-2 text-[11px] space-y-1")
                      .children(
                        h.div.class("flex items-center justify-between gap-2").children(
                          h.div.class("flex items-center gap-1.5 min-w-0").children(
                            Badge(h, { variant: "outline", class: cn("text-[10px] font-mono", signalStatusTone(sig.status)) }).children(
                              sig.status,
                            ),
                            h.span.class("font-mono text-foreground font-medium truncate").children(sig.signal_name),
                          ),
                          h.div.class("flex items-center gap-1.5 shrink-0").children(
                            h.span.class("text-[10px] font-mono text-muted-foreground").children(
                              fmtShortTime(sig.delivered_at ?? sig.created_at),
                            ),
                            sig.status === "waiting"
                              ? Button(h, { variant: "outline", size: "xs", class: "h-5 px-1.5 text-[10px]" })
                                  .on("click", () =>
                                    opts.onSelectPreset(
                                      sig.signal_name,
                                      sig.signal_name.startsWith("human_approval")
                                        ? JSON.stringify({ decision: "approved", reviewer: "operator" }, null, 2)
                                        : "{}",
                                      true,
                                    ),
                                  )
                                  .children("Fill")
                              : null,
                          ),
                        ),
                        sig.payload_json && sig.payload_json !== "{}"
                          ? h.pre.class("font-mono text-[10px] text-zinc-400 truncate").children(sig.payload_json)
                          : null,
                      ),
                  ),
                ),
          ),
        ),
  });
};
