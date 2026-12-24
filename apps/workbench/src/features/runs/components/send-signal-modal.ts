import { isHumanApprovalSignal } from "@factorify/application/control-plane/schemas";
import { HUMAN_APPROVAL_SIGNAL } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Button } from "@wb/components/ui/button";
import { FormDialog } from "@wb/components/ui/dialog";
import { Input } from "@wb/components/ui/input";
import { CheckField, fieldLabelClass, LabelledField } from "@wb/components/ui/labelled-field";
import { Textarea } from "@wb/components/ui/textarea";
import { NativeSelect, NativeSelectOption, nativeSelectOptions } from "@wb/components/ui/native-select";
import { Busy } from "@wb/lib/field-schemas";
import type { EntrySignals } from "@wb/lib/run-entries";
import type { WorkflowSignalRow } from "@wb/lib/types";
import { fmtShortTime, isJson, parseJsonSafe } from "@wb/lib/format";

export const SignalModalStateSchema = Schema.Struct({
  open: Schema.Boolean,
  signalName: Schema.String,
  payloadJson: Schema.String,
  note: Schema.String,
  wakeRun: Schema.Boolean,
  sending: Busy,
  error: Schema.NullOr(Schema.String),
});
export type SignalModalState = typeof SignalModalStateSchema.Type;

interface SignalPreset {
  readonly id: string;
  readonly label: string;
  readonly signalName: string;
  readonly payloadJson: string;
  readonly wakeRun: boolean;
}

const reviewPayload = (answer: { readonly decision: string; readonly reviewer: string; readonly rewindToStage?: string }) => JSON.stringify(answer, null, 2);

const APPROVE: SignalPreset = {
  id: "approve",
  label: "Your approval",
  signalName: HUMAN_APPROVAL_SIGNAL,
  payloadJson: reviewPayload({ decision: "approved", reviewer: "operator" }),
  wakeRun: true,
};

export const initialSignalModalState: SignalModalState = {
  open: false,
  signalName: APPROVE.signalName,
  payloadJson: APPROVE.payloadJson,
  note: "",
  wakeRun: true,
  sending: false,
  error: null,
};

/** What a run can be sent: each signal it waits for, and an approval when it waits for a review. */
const entrySignalPresets = ({ awaited, awaitsReview }: EntrySignals): ReadonlyArray<SignalPreset> => [
  ...awaited.map((name) => ({ id: `signal:${name}`, label: name, signalName: name, payloadJson: "{}", wakeRun: true })),
  ...(awaitsReview ? [APPROVE] : []),
];

/** The draft to open the form with: the signal that was `wanted`, or else the first one the run waits for unless something was typed already. */
export const signalDraftFor = (state: SignalModalState, signals: EntrySignals | undefined, wanted?: string): SignalModalState => {
  if (wanted !== undefined) return state.signalName === wanted ? state : { ...state, signalName: wanted, payloadJson: "{}", wakeRun: true };
  const first = signals && signals.awaited.length > 0 ? entrySignalPresets(signals)[0] : undefined;
  const untouched =
    state.signalName === initialSignalModalState.signalName && state.payloadJson === initialSignalModalState.payloadJson;
  return first && untouched ? { ...state, signalName: first.signalName, payloadJson: first.payloadJson, wakeRun: first.wakeRun } : state;
};

const RewindPayloadSchema = Schema.Struct({ rewindToStage: Schema.optionalKey(Schema.String) });

export const SendSignalModal = <Msg>(
  h: Html.H<Msg>,
  opts: {
    readonly state: SignalModalState;
    readonly signals: ReadonlyArray<WorkflowSignalRow>;
    /** What the run waits for, and where a review may send it back to. */
    readonly entrySignals: EntrySignals;
    readonly onClose: Msg;
    readonly onChange: (state: SignalModalState) => Msg;
    readonly onSubmit: Msg;
  },
) => {
  const { state, signals, entrySignals } = opts;
  if (!state.open) return null;
  const presets = entrySignalPresets(entrySignals);

  const isWrong = state.payloadJson.trim() !== "" && !isJson(state.payloadJson);
  /** What is sent has changed, so what was said against it no longer counts. */
  const redraft = (change: Partial<Pick<SignalModalState, "signalName" | "payloadJson" | "wakeRun">>) => opts.onChange({ ...state, ...change, error: null });

  const name = LabelledField(
    h,
    { label: "Signal" },
    Input(h, { class: "font-mono", props: { value: state.signalName }, onUpdate: ({ value }) => redraft({ signalName: value }) }).attrs({ placeholder: "The name the workflow waits for", spellcheck: "false" }),
  );
  const sendBack = LabelledField(
    h,
    { label: "Or send the run back to" },
    NativeSelect(h, {
      class: "w-full",
      value: parseJsonSafe(RewindPayloadSchema, state.payloadJson, {}).rewindToStage ?? "",
      onChange: ({ value }) => redraft({ signalName: APPROVE.signalName, payloadJson: reviewPayload({ decision: "rewind", reviewer: "operator", rewindToStage: value }), wakeRun: true }),
    }).children(NativeSelectOption(h).attr("value", "").children("Pick what it has finished"), nativeSelectOptions(h, entrySignals.rewindTo)),
  );

  return FormDialog(
    h,
    {
      title: "Send a signal",
      text: "A signal tells a run something it waits for. One that is sent early is kept until the run asks for it.",
      onClose: opts.onClose,
      onSubmit: opts.onSubmit,
      send: state.sending ? "Sending..." : "Send",
      canSend: state.signalName.trim() !== "" && !isWrong,
      busy: state.sending,
      refusal: state.error && `It was not sent. ${state.error}`,
    },
    h.div.class("space-y-5").children(
      presets.length === 0
        ? null
        : h.div.class("space-y-1.5").children(
            h.div.class(fieldLabelClass).children("This run waits for"),
            h.div.class("flex flex-wrap gap-1.5").children(
              presets.map((preset) => {
                const chosen = state.signalName === preset.signalName && state.payloadJson === preset.payloadJson;
                return Button(h, { variant: chosen ? "secondary" : "outline", size: "sm", class: preset === APPROVE ? undefined : "font-mono" })
                  .key(preset.id)
                  .attr("aria-pressed", `${chosen}`)
                  .on("click", () => redraft({ signalName: preset.signalName, payloadJson: preset.payloadJson, wakeRun: preset.wakeRun }))
                  .children(preset.label);
              }),
            ),
          ),

      entrySignals.awaitsReview ? h.div.class("grid gap-4 sm:grid-cols-2").children(name, sendBack) : name,

      LabelledField(
        h,
        { label: "What to tell the run, as JSON", wrong: isWrong ? "This is not JSON" : undefined },
        Textarea(h, { class: "min-h-24 font-mono", props: { value: state.payloadJson }, onUpdate: ({ value }) => redraft({ payloadJson: value }) }).attrs({ placeholder: '{"answer": "yes"}', spellcheck: "false" }),
      ),

      LabelledField(
        h,
        { label: "Note (optional)" },
        Input(h, { props: { value: state.note }, onUpdate: ({ value }) => opts.onChange({ ...state, note: value }) }).attr("placeholder", "Why you send it"),
      ),

      CheckField(h, { label: "Set the run going again if it is paused or waits for a review", checked: state.wakeRun, onToggle: opts.onChange({ ...state, wakeRun: !state.wakeRun }) }),

      signals.length === 0
        ? null
        : h.div.class("space-y-1 border-t border-border/60 pt-4").children(
            h.div.class(fieldLabelClass).children("Signals so far"),
            h.ul.class("max-h-48 divide-y divide-border/60 overflow-y-auto text-xs").children(
              signals.map((sig) =>
                h.li.key(sig.id).class("space-y-1 py-2").children(
                  h.div.class("flex flex-wrap items-center gap-x-2 gap-y-1").children(
                    StatusBadge(h, sig.status, "shrink-0"),
                    h.span.class("min-w-0 font-mono font-medium wrap-anywhere").children(sig.signal_name),
                    sig.status === "waiting"
                      ? Button(h, { variant: "outline", size: "xs" })
                          .on("click", () =>
                            redraft({ signalName: sig.signal_name, payloadJson: isHumanApprovalSignal(sig.signal_name) ? APPROVE.payloadJson : "{}", wakeRun: true }),
                          )
                          .children("Fill in")
                      : null,
                    h.span.class("ml-auto shrink-0 text-muted-foreground tabular-nums").children(fmtShortTime(sig.delivered_at ?? sig.created_at)),
                  ),
                  sig.payload_json && sig.payload_json !== "{}" ? h.pre.class("font-mono text-[11px] whitespace-pre-wrap text-muted-foreground wrap-anywhere").children(sig.payload_json) : null,
                ),
              ),
            ),
          ),
    ),
  );
};
