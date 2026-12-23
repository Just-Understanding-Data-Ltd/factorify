import { Schema } from "effect";
import { SendWorkflowSignalInputSchema } from "../schemas-execution";
import { contract } from "./contract";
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
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/runs/:runId/signals" },
  input: Schema.Struct({ ...SendWorkflowSignalInputSchema.fields, ...RunIdInput.fields }),
});

export const workflowSignalContracts = [listRunSignals, sendRunSignal] as const;
