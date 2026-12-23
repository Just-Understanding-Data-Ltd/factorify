import { Schema } from "effect";
import { SendWorkflowSignalInputSchema } from "../schemas-execution";
import { contract, SPENDS } from "./contract";
import { RunIdInput } from "./runs";

export const listRunSignals = contract({
  id: "signals.list",
  summary: "List the workflow signals sent to or awaited by a run, newest first.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/runs/:runId/signals" },
  input: RunIdInput,
});

export const sendRunSignal = contract({
  id: "signals.send",
  summary: "Send a named signal to a run, waking a run that waits for it, or kept until its workflow does.",
  details: "The signal human_approval, or human_approval:<gateId>, answers a review that waits, as approvals.resolve does. A retry with the same `requestId` answers with the first signal and changes nothing.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/runs/:runId/signals",
    otherStatuses: { 409: "The run has ended, or no review waits for the decision", 413: "The payload is too large, or too many signals wait to be taken" },
  },
  input: Schema.Struct({ ...SendWorkflowSignalInputSchema.fields, ...RunIdInput.fields }),
  // It can send a run back, as approvals.resolve can.
  effects: { ...SPENDS, destructive: true },
});

export const contracts = [listRunSignals, sendRunSignal] as const;
