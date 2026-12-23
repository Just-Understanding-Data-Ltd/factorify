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
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/runs/:runId/signals" },
  input: Schema.Struct({ ...SendWorkflowSignalInputSchema.fields, ...RunIdInput.fields }),
  effects: SPENDS,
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
