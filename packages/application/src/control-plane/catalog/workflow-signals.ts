import { WorkflowSignalSchema } from "@domains/factory-runs/api";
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
  output: Schema.Struct({ runId: Schema.String, signals: Schema.Array(WorkflowSignalSchema) }),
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
  output: Schema.Struct({
    ok: Schema.Literal(true),
    signal: WorkflowSignalSchema,
    /** Whether something of the run waited for it. */
    matchedWaiter: Schema.Boolean,
    /** The review it answered. */
    resolvedApprovalId: Schema.NullOr(Schema.String),
    /** What the run became; null when the signal changed nothing about it. */
    nextRunStatus: Schema.NullOr(Schema.String),
    /** Whether it had been sent before, with the same `requestId`. */
    duplicate: Schema.Boolean,
  }),
  // It can send a run back, as approvals.resolve can.
  effects: { ...SPENDS, destructive: true },
});

export const contracts = [listRunSignals, sendRunSignal] as const;
