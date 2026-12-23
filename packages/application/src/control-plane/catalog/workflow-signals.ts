import { Schema } from "effect";
import { AwaitWorkflowSignalInputSchema, SendWorkflowSignalInputSchema } from "../schemas-execution";
import { contract, SPENDS, WRITE } from "./contract";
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
  summary: "Send a named signal to a run, waking a waiting step or buffering it until one awaits.",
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

export const awaitRunSignal = contract({
  id: "signals.await",
  summary: "Await a named signal for a run: consume a buffered one now, or register a durable waiter.",
  auth: "worker-bearer",
  http: { method: "POST", path: "/v1/runs/:runId/signals/await" },
  input: Schema.Struct({ ...AwaitWorkflowSignalInputSchema.fields, ...RunIdInput.fields }),
  effects: WRITE,
});

export const contracts = [listRunSignals, sendRunSignal, awaitRunSignal] as const;
